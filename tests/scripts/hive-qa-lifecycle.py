"""Opt-in installed Hive QA acceptance checks in a fresh WSL test base."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "scripts/hive-qa.py"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--base", type=Path, required=True)
parser.add_argument("--config", type=Path, required=True)
args = parser.parse_args()
os.umask(0o077)
proof = args.base / "acceptance"
proof.mkdir(mode=0o700)
common = ["--workspaces-root", str(args.base), "--config", str(args.config)]
prefix = [sys.executable, "-B", str(CLI), *common]


def paths(label):
    return proof / (label + ".stdout"), proof / (label + ".stderr")


def invoke(label, *flags, expected=0, override=None, stdin=subprocess.DEVNULL):
    stdout, stderr = paths(label)
    command = [*(override or prefix), *flags]
    (proof / (label + ".argv.json")).write_text(json.dumps(command))
    with stdout.open("xb") as output, stderr.open("xb") as errors:
        result = subprocess.run(command, stdin=stdin, stdout=output, stderr=errors, check=False)
    (proof / (label + ".exit")).write_text(str(result.returncode) + "\n")
    assert result.returncode == expected, (label, result.returncode, stderr.read_text(), stdout.read_text())
    print(label, "PASS", flush=True)
    return stdout.read_text()


def run_key(output):
    return output.splitlines()[0].split()[1]


def snapshot(label, key):
    return json.loads(invoke(label, "report", key, "--json"))


def injected(code):
    suffix = f"\nsys.argv = [{str(CLI)!r}, *sys.argv[1:]]\nrunpy.run_path(sys.argv[0], run_name='__main__')"
    init = f"import os, pathlib, runpy, sys, time\nsys.path.insert(0, {str(CLI.parent)!r})\n"
    return [sys.executable, "-B", "-c", init + code + suffix, *common]


def await_file(path, process):
    deadline = time.monotonic() + 120
    while not path.exists() and process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    assert path.exists(), ("checkpoint not reached", process.poll())


def main():
    with open("/dev/tty", "rb") as terminal:
        first = run_key(invoke("regression-tty", "run", "--suite", "regression", "--synthetic-writes", stdin=terminal))
    second = run_key(invoke("regression-stdin-closed", "run", "--suite", "regression", "--synthetic-writes"))
    left, right = snapshot("regression-tty-report", first), snapshot("regression-closed-report", second)
    assert first != second and left["state"] == right["state"] == "completed"
    assert len(left["cases"]) == 8 and all(case["verdict"] == "passed" for case in left["cases"] + right["cases"])
    compare = json.loads(invoke("version-compare", "report", "--compare", first, second))
    assert compare["comparable"] and len(compare["cases"]) == 8

    checkpoint, resume = proof / "between-cases", proof / "resume"
    hold_code = f'''
from hive_qa import runner
original = runner.execute_case
def hold(*args):
    plan = args[4]
    if plan["variant"] == "b":
        pathlib.Path({str(checkpoint)!r}).touch()
        deadline = time.monotonic() + 90
        while not pathlib.Path({str(resume)!r}).exists():
            if time.monotonic() > deadline:
                raise RuntimeError("QA lock-test checkpoint timed out")
            time.sleep(0.05)
    return original(*args)
runner.execute_case = hold
'''
    stdout, stderr = paths("first-slot-owner")
    owner_call = [*injected(hold_code), "run", "--suite", "smoke", "--slot", "a=managed-alpha", "--slot", "b=managed-beta"]
    with stdout.open("xb") as output, stderr.open("xb") as errors:
        owner = subprocess.Popen(owner_call, stdout=output, stderr=errors, stdin=subprocess.DEVNULL)
        try:
            await_file(checkpoint, owner)
            owner_key = run_key(stdout.read_text())
            contender = run_key(invoke("same-slots-refused", "run", "--suite", "smoke",
                                       "--slot", "a=managed-alpha", "--slot", "b=managed-beta", expected=1))
            conflict = snapshot("same-slots-report", contender)
            assert owner_key in conflict["reason"] and "managed-" in conflict["reason"]
            invoke("clean-shared-slot-refused", "clean", "managed-alpha", expected=1)
            active = json.loads(invoke("active-evidence-protected", "evidence", "prune", "--preview"))
            assert any(item["run"] == owner_key and item["protected"] == "active or unresolved"
                       for item in active["candidates"])
        finally:
            resume.touch()
            code = owner.wait(timeout=120)
            (proof / "first-slot-owner.exit").write_text(str(code) + "\n")
            assert code == 0, stderr.read_text()
    invoke("clean-named-alpha", "clean", "managed-alpha")
    managed = args.base / "hive-qa-sandboxes"
    assert not (managed / "managed-alpha").exists() and (managed / "managed-beta").is_dir()
    invoke("clean-named-beta", "clean", "managed-beta")

    crash_code = '''
from hive_qa.store import Store
original = Store.put
def crash(self, path, value, *args, **kwargs):
    if path.name == "exit.json" and path.parent.name.endswith("-issue-create") and value["process_exit"] == 0:
        os._exit(75)
    return original(self, path, value, *args, **kwargs)
Store.put = crash
'''
    crashed = run_key(invoke("after-commit-before-exit", "run", "--case", "cli.issue.replay",
                             "--slot", "a=interrupted-issue", "--synthetic-writes", expected=75,
                             override=injected(crash_code)))
    observed = snapshot("interrupted-report", crashed)
    case = observed["cases"][0]
    assert observed["state"] == "interrupted" and case["verdict"] == "error"
    assert case["steps"][0]["exit"]["process_exit"] == "unobserved" and case["steps"][0]["partial_files"]
    invoke("interrupted-slot-refused", "run", "--case", "cli.issue.replay",
           "--slot", "a=interrupted-issue", "--synthetic-writes", expected=1)
    resolved = json.loads(invoke("interrupted-exact-reconcile", "reconcile", crashed))
    assert resolved[0]["state"] == "committed"
    after = snapshot("after-reconcile-report", crashed)
    assert after["state"] == "interrupted" and after["released"]
    assert after["cases"][0]["verdict"] == "error"
    assert after["cases"][0]["steps"][0]["exit"]["process_exit"] == "unobserved"
    partial = after["cases"][0]["steps"][0]["evidence"][0]
    future = injected("from hive_qa import store as results\nresults.now = lambda: 4102444800")
    selected = json.loads(invoke("preview-expiry", "evidence", "prune", "--preview", override=future))
    assert any(item["id"] == partial["id"] and item["protected"] is None for item in selected["candidates"])
    invoke("expire-partial-original", "evidence", "prune", "--apply", "--evidence", partial["id"], override=future)
    expired = snapshot("post-expiry-report", crashed)
    step = expired["cases"][0]["steps"][0]
    assert step["exit"]["process_exit"] == "unobserved" and step["evidence"][0]["state"] == "expired"

    raw = left["cases"][0]["steps"][0]["evidence"][0]
    shared = json.loads(invoke("redacted-share", "evidence", "share", first, "--evidence", raw["id"]))
    reread = json.loads(invoke("redacted-share-existing", "evidence", "share", first, "--evidence", raw["id"]))
    assert shared["path"] == reread["path"] and not shared["already_published"] and reread["already_published"]
    fresh = run_key(invoke("fresh-reproduction", "run", "--from", crashed, "--case", "cli.issue.replay",
                           "--synthetic-writes"))
    fresh_run = args.base / "hive-qa-results/runs" / fresh
    fresh_intent = json.loads(next(fresh_run.glob("cases/*/*/attempt-*/write-intent.json")).read_text())
    old = resolved[0]["intent"]
    assert all(fresh_intent[key] != old[key] for key in ("workspace_id", "area_id", "generation", "request_id"))
    invoke("clean-reconciled-sandbox", "clean", "interrupted-issue")

    cleanup_crash = '''
from hive_qa.store import Store
original = Store.put
def crash(self, path, value, *args, **kwargs):
    if path.parent.name == "cleanup" and path.name == "a.json" and value.get("outcome") == "cleared":
        pathlib.Path(value["quarantine"]).rmdir()
        os._exit(76)
    return original(self, path, value, *args, **kwargs)
Store.put = crash
'''
    interrupted = run_key(invoke("after-A-delete-before-confirmation", "run", "--suite", "smoke",
                                 expected=76, override=injected(cleanup_crash)))
    run_path = args.base / "hive-qa-results/runs" / interrupted
    intent = json.loads((run_path / "cleanup/a.intent.json").read_text())
    original_root, quarantine = Path(intent["root"]), Path(intent["quarantine"])
    assert intent["stop_verified"] and not original_root.exists() and not quarantine.exists()
    assert not (run_path / "cleanup/a.json").exists()
    original_root.mkdir(mode=0o700)
    (original_root / "protected").write_text("separate directory, not the original generation\n")
    invoke("replacement-cleanup-refused", "reconcile", interrupted, expected=1)
    assert (original_root / "protected").read_text().startswith("separate")
    protected = args.base / "preserved-replacement"
    original_root.rename(protected)
    invoke("resume-A-cleanup", "reconcile", interrupted)
    assert json.loads((run_path / "cleanup/a.json").read_text())["outcome"] == "already-absent"
    assert json.loads((run_path / "cleanup/b.json").read_text())["outcome"] == "cleared"
    assert (run_path / "released.json").is_file() and (protected / "protected").is_file()

    quarantine_crash = '''
from hive_qa import cleanup
original = cleanup.rename_new
def crash(source, destination, **kwargs):
    original(source, destination, **kwargs)
    if destination.startswith(".cleanup-") and destination.endswith("-a"):
        os._exit(77)
cleanup.rename_new = crash
'''
    moved = run_key(invoke("after-A-quarantine-rename", "run", "--case", "cli.scope.partial",
                           expected=77, override=injected(quarantine_crash)))
    moved_path = args.base / "hive-qa-results/runs" / moved
    moved_intent = json.loads((moved_path / "cleanup/a.intent.json").read_text())
    assert not Path(moved_intent["root"]).exists() and Path(moved_intent["quarantine"]).is_dir()
    invoke("resume-quarantined-A", "reconcile", moved)
    assert not any(Path(moved_intent["quarantine"]).iterdir()) and (moved_path / "released.json").is_file()

    swap_after_pin = '''
from hive_qa import cleanup
original = cleanup.drain_tree
def swap(fd, verify):
    path = pathlib.Path(os.readlink(f"/proc/self/fd/{fd}"))
    if path.name.startswith(".cleanup-") and path.name.endswith("-a"):
        path.rename(path.with_name(path.name + ".displaced"))
        path.mkdir(mode=0o700)
        (path / "protected").write_text("replacement content must survive\\n")
    return original(fd, verify)
cleanup.drain_tree = swap
'''
    swapped = run_key(invoke("quarantine-replaced-after-pin", "run", "--case", "cli.scope.partial",
                             expected=1, override=injected(swap_after_pin)))
    swapped_path = args.base / "hive-qa-results/runs" / swapped
    swap_intent = json.loads((swapped_path / "cleanup/a.intent.json").read_text())
    quarantine = Path(swap_intent["quarantine"])
    displaced = quarantine.with_name(quarantine.name + ".displaced")
    assert (quarantine / "protected").read_text() == "replacement content must survive\n"
    assert (displaced / ".local/share/hive-qa/workspace/db").is_dir()
    assert (swapped_path / "cleanup/a.unresolved.json").exists()
    assert not (swapped_path / "cleanup/a.json").exists() and not (swapped_path / "released.json").exists()
    replacement = args.base / "preserved-quarantine-replacement"
    quarantine.rename(replacement)
    invoke("missing-unresolved-inode-refused", "reconcile", swapped, expected=1)
    assert not (swapped_path / "released.json").exists()
    displaced.rename(quarantine)
    tag = "user.hive_qa_cleanup_generation"
    os.setxattr(quarantine, tag, b"different-generation")
    invoke("same-inode-different-generation-refused", "reconcile", swapped, expected=1)
    assert not (swapped_path / "cleanup/a.json").exists() and not (swapped_path / "released.json").exists()
    assert (quarantine / ".local/share/hive-qa/workspace/db").is_dir()
    os.setxattr(quarantine, tag, swap_intent["inode_tag"].encode())
    invoke("resume-only-original-inode", "reconcile", swapped)
    assert not any(quarantine.iterdir()) and (swapped_path / "released.json").is_file()
    assert (replacement / "protected").read_text() == "replacement content must survive\n"

    short_write = '''
from pathlib import Path
original = Path.open
class Stall:
    def __init__(self, stream):
        self.stream, self.first = stream, True
    def __enter__(self):
        return self
    def __exit__(self, *args):
        self.stream.close()
    def fileno(self):
        return self.stream.fileno()
    def write(self, data):
        if self.first:
            self.first = False
            return self.stream.write(data[:100])
        return 0
def selected(path, *args, **kwargs):
    stream = original(path, *args, **kwargs)
    if args == ("xb",) and path.name == "stdout" and path.parent.name.endswith("-issue-saved"):
        return Stall(stream)
    return stream
Path.open = selected
'''
    partial_run = run_key(invoke("installed-Hive-short-write", "run", "--suite", "smoke",
                                 expected=1, override=injected(short_write)))
    partial_record = snapshot("installed-Hive-partial-report", partial_run)
    first_case = partial_record["cases"][0]
    assert first_case["verdict"] == "error" and first_case["steps"][0]["exit"]["process_exit"] == 0
    item = first_case["steps"][0]["evidence"][0]
    assert item["length"] == 100 and not item["complete"] and item["state"] == "partial"
    invoke("reconcile-partial-capture", "reconcile", partial_run)

    failed_assertion = '''
from hive_qa.cases import Cases
from hive_qa.fixture import ProductFailure
original = Cases.run_action
def fail(self, *args):
    original(self, *args)
    raise ProductFailure("Synthetic assertion fault for report validation.")
Cases.run_action = fail
'''
    failed = run_key(invoke("original-product-failure", "run", "--case", "cli.scope.partial",
                            expected=1, override=injected(failed_assertion)))
    follow_up = run_key(invoke("reproduced-failure-passed", "run", "--from", failed, "--failed"))
    report = invoke("follow-up-report-readable", "report", follow_up)
    history = invoke("follow-up-history-readable", "report", "--history")
    assert all(len(line) <= 80 for line in report.splitlines() + history.splitlines())
    assert failed in report and "Original verdict failed" in report
    assert f"Follow-up [{follow_up}]" in history and "Original failed cases 1" in history
    recovered = snapshot("follow-up-report-json", follow_up)
    assert [case["verdict"] for case in recovered["cases"]] == ["passed"]
    assert [case["verdict"] for case in recovered["origin"]["cases"]] == ["failed"]

    multiple = '''
from hive_qa import runner
from hive_qa.cases import Cases
from hive_qa.fixture import ProductFailure
original_action, original_execute = Cases.run_action, runner.execute_case
def fail(self, *args):
    original_action(self, *args)
    raise ProductFailure("First attempt synthetic assertion fault.")
def twice(store, run, folder, manifest, plan, fixtures):
    Cases.run_action = fail
    path, outcome = original_execute(store, run, folder, manifest, plan, fixtures)
    store.put(path / "result.json", outcome, run, essential=True)
    Cases.run_action = original_action
    return original_execute(store, run, folder, manifest, plan, fixtures)
runner.execute_case = twice
'''
    twice = run_key(invoke("same-case-two-attempts", "run", "--case", "cli.scope.partial",
                           override=injected(multiple)))
    aggregate = snapshot("same-case-two-attempts-report", twice)
    assert len(aggregate["cases"]) == 1 and aggregate["cases"][0]["attempts"] == 2
    assert [row["verdict"] for row in aggregate["cases"][0]["attempt_history"]] == ["failed", "passed"]
    summary = invoke("same-case-two-attempts-readable", "report", twice)
    assert "Plan 1 · Attempts 2" in summary and "Attempt 1 · failed" in summary
    assert all(len(line) <= 80 for line in summary.splitlines())
    assert not any(managed.iterdir()), list(managed.iterdir())
    print("All WSL installed CLI acceptance checks passed.", flush=True)


if __name__ == "__main__":
    main()
