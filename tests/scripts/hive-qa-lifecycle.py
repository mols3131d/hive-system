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
    assert not any(managed.iterdir()), list(managed.iterdir())
    print("All WSL installed CLI acceptance checks passed.", flush=True)


if __name__ == "__main__":
    main()
