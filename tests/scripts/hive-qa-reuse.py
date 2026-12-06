"""Exercise steady-state directory reuse and actual legacy WSL cleanup intents."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--base", type=Path, required=True)
parser.add_argument("--config", type=Path, required=True)
parser.add_argument("--legacy-source", type=Path, required=True)
args = parser.parse_args()
os.umask(0o077)
proof = args.base / "reuse-acceptance"
proof.mkdir()


def command_for(source, base, commands, hook=None):
    script = source / "scripts/hive-qa.py"
    if hook is None:
        command = [sys.executable, "-B", str(script)]
    else:
        program = f"import os, sys, runpy\nsys.path.insert(0, {str(script.parent)!r})\n{hook}"
        program += f"\nsys.argv=[{str(script)!r},*sys.argv[1:]]\nrunpy.run_path(sys.argv[0],run_name='__main__')"
        command = [sys.executable, "-B", "-c", program]
    return [*command, "--workspaces-root", str(base), "--config", str(args.config), *commands]


def cli(source, base, label, *commands, expected=0, hook=None):
    output = subprocess.run(command_for(source, base, commands, hook), stdin=subprocess.DEVNULL,
                            capture_output=True, check=False)
    (proof / (label + ".stdout")).write_bytes(output.stdout)
    (proof / (label + ".stderr")).write_bytes(output.stderr)
    (proof / (label + ".exit")).write_text(f"{output.returncode}\n")
    assert output.returncode == expected, (label, output.returncode, output.stderr, output.stdout)
    print(label, "PASS", flush=True)
    return output.stdout.decode()


def get_json(path):
    return json.loads(path.read_text())


def run_dir(base, output):
    return base / "hive-qa-results/runs" / output.splitlines()[0].split()[1]


def inventory(root):
    return [(str(path.relative_to(root)), path.lstat().st_ino, path.lstat().st_size)
            for path in sorted(root.rglob("*"))]


def steady_state():
    base = args.base / "steady"
    base.mkdir()
    observations = []
    identities = set()
    quiet_inodes = set()
    for index in range(4):
        output = cli(ROOT, base, f"repeated-{index + 1}", "run", "--case", "cli.scope.partial")
        folder = run_dir(base, output)
        cleanup = get_json(folder / "cleanup/a.json")
        marker = get_json(folder / "cleanup/a.intent.json")
        assert (folder / "released.json").is_file() and cleanup["reusable"] and cleanup["outcome"] == "cleared"
        holding = base / ".hive-qa-cleanup"
        anchors = sorted(path for path in holding.iterdir() if path.is_dir())
        assert len(anchors) == 1 and not any(anchors[0].iterdir())
        inode = anchors[0].stat().st_ino
        quiet_inodes.add(inode)
        identities.add((cleanup["workspace_id"], cleanup["generation"]))
        assert os.getxattr(anchors[0], "user.hive_qa_cleanup_generation").decode() == marker["inode_tag"]
        assert not any((base / "hive-qa-sandboxes").iterdir())
        info = os.statvfs(base)
        observations.append({"run": folder.name, "workspace": cleanup["workspace_id"],
                             "generation": cleanup["generation"], "retired_path": str(anchors[0]),
                             "retained_inode": inode, "directories": len(anchors), "occupied_blocks": anchors[0].stat().st_blocks,
                             "file_count": sum(path.is_file() for path in holding.iterdir()),
                             "filesystem_free_blocks": info.f_bavail, "filesystem_free_inodes": info.f_favail})
        if index:
            reuse = next((folder / "reuse").glob("*.json"))
            check = get_json(reuse)
            assert check["from_run"] == observations[index - 1]["run"] and check["directory_identity"][1] == inode
    (proof / "steady-state.json").write_text(json.dumps(observations, indent=2) + "\n")
    assert len(quiet_inodes) == 1 and len(identities) == 4
    assert len({item["workspace"] for item in observations}) == len({item["generation"] for item in observations}) == 4
    assert len({item["occupied_blocks"] for item in observations}) == 1
    print("One retained inode across four completed generations.", flush=True)


def competing_reuse():
    base = args.base / "steady"
    reached, resume = proof / "active-owner", proof / "allow-owner-exit"
    hook = f'''
import time
from pathlib import Path
from hive_qa import runner
execute = runner.execute_case
def pause(*args):
    Path({str(reached)!r}).touch()
    deadline = time.monotonic() + 90
    while not Path({str(resume)!r}).exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    return execute(*args)
runner.execute_case = pause
'''
    stdout = proof / "reuse-owner.stdout"
    with stdout.open("xb") as out, (proof / "reuse-owner.stderr").open("xb") as err:
        process = subprocess.Popen(command_for(ROOT, base, ["run", "--case", "cli.scope.partial"], hook),
                                   stdout=out, stderr=err, stdin=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 90
            while not reached.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            assert reached.exists()
            owner = run_dir(base, stdout.read_text())
            loan = get_json(next((owner / "reuse").glob("*.json")))
            contender = cli(ROOT, base, "concurrent-new-inode", "run", "--case", "cli.scope.partial")
        finally:
            resume.touch()
            status = process.wait(timeout=90)
            (proof / "reuse-owner.exit").write_text(f"{status}\n")
            assert status == 0
    concurrent_id = get_json(run_dir(base, contender) / "cleanup/a.json")["directory_identity"]
    assert loan["directory_identity"] != concurrent_id
    assert {path.stat().st_ino for path in (base / ".hive-qa-cleanup").iterdir() if path.is_dir()} == {
        loan["directory_identity"][1], concurrent_id[1],
    }
    cli(ROOT, base, "serial-after-two-active", "run", "--case", "cli.scope.partial")
    assert len([path for path in (base / ".hive-qa-cleanup").iterdir() if path.is_dir()]) == 2
    print("Two overlapping fixtures use distinct inodes and the next run reuses the existing pool.", flush=True)


LEGACY_HOOK = '''
from hive_qa import cleanup
original = cleanup.rename_new
def crash(source, destination):
    original(source, destination)
    if destination.name.startswith(".cleanup-"):
        os._exit(79)
cleanup.rename_new = crash
'''


def legacy_fixture(label):
    base = args.base / label
    base.mkdir()
    started = cli(args.legacy_source, base, label + "-f4-crash", "run", "--case", "cli.scope.partial",
                  expected=79, hook=LEGACY_HOOK)
    folder = run_dir(base, started)
    intent = folder / "cleanup/a.intent.json"
    data = get_json(intent)
    assert "parents" not in data and "inode_tag" not in data
    anchor = Path(data["quarantine"])
    assert anchor.parent == base / "hive-qa-sandboxes" and anchor.is_dir()
    assert (anchor / ".managed-qa.json").is_file()
    assert not Path(data["root"]).exists() and not (folder / "released.json").exists()
    return base, folder, intent, anchor


def legacy_recovery():
    base, folder, intent, anchor = legacy_fixture("legacy-recover")
    checksum = hashlib.sha256(intent.read_bytes()).hexdigest()
    interrupt = '''
from pathlib import Path
from hive_qa import cleanup
original = cleanup.drain_tree
def crash(fd, verify):
    root = Path(os.readlink(f"/proc/self/fd/{fd}"))
    original(fd, verify)
    if root.name.startswith(".cleanup-"):
        os._exit(78)
cleanup.drain_tree = crash
'''
    cli(ROOT, base, "legacy-drained-before-confirmation", "reconcile", folder.name, expected=78, hook=interrupt)
    binding = get_json(folder / "cleanup/a.binding.json")
    assert binding["intent_sha256"] == checksum and binding["parents"]["holding"][1] == anchor.parent.stat().st_ino
    assert not any(anchor.iterdir()) and not (folder / "released.json").exists()
    assert os.getxattr(anchor, "user.hive_qa_cleanup_generation").decode() == binding["inode_tag"]
    cli(ROOT, base, "legacy-resume-with-durable-binding", "reconcile", folder.name)
    assert get_json(folder / "cleanup/a.json")["outcome"] == "cleared"
    assert (folder / "released.json").exists() and not any(anchor.iterdir())
    assert hashlib.sha256(intent.read_bytes()).hexdigest() == checksum


def legacy_binding_durability():
    base, folder, intent, anchor = legacy_fixture("legacy-binding-publish")
    binding = folder / "cleanup/a.binding.json"
    original_intent = intent.read_bytes()
    reservation, = (base / "hive-qa-results/reservations").glob("*.json")
    original_reservation = reservation.read_bytes()

    def snapshot():
        entries = inventory(anchor)
        contents = {}
        for name, _, _ in entries:
            path = anchor / name
            if path.is_symlink():
                contents[name] = os.readlink(path)
            elif path.is_file():
                with path.open("rb") as file:
                    contents[name] = hashlib.file_digest(file, "sha256").hexdigest()
        return {"entries": entries, "contents": contents}

    before = snapshot()
    interrupt = '''
from pathlib import Path
from hive_qa import store
original = store.rename_new
def crash(source, destination):
    original(source, destination)
    if Path(destination).name == "a.binding.json":
        print("Interrupted immediately after binding rename", file=sys.stderr, flush=True)
        os._exit(77)
store.rename_new = crash
'''
    cli(ROOT, base, "legacy-binding-renamed-before-parent-sync", "reconcile", folder.name,
        expected=77, hook=interrupt)
    original_binding = binding.read_bytes()
    assert get_json(binding)["intent_sha256"] == hashlib.sha256(original_intent).hexdigest()
    assert snapshot() == before and not (folder / "released.json").exists()

    for label, target in (("file", binding), ("parent", binding.parent)):
        fail_sync = f'''
import errno
original = os.fsync
def fail(fd):
    if os.readlink(f"/proc/self/fd/{{fd}}") == {str(target)!r}:
        os.fsync = original
        print("Injected EIO syncing the legacy binding {label}", file=sys.stderr, flush=True)
        raise OSError(errno.EIO, "injected legacy binding fsync failure")
    original(fd)
os.fsync = fail
'''
        case = f"legacy-binding-{label}-sync-eio"
        cli(ROOT, base, case, "reconcile", folder.name, expected=1, hook=fail_sync)
        after = snapshot()
        assert after == before
        assert intent.read_bytes() == original_intent and binding.read_bytes() == original_binding
        assert reservation.read_bytes() == original_reservation
        assert not (folder / "cleanup/a.json").exists() and not (folder / "released.json").exists()
        error = (proof / (case + ".stderr")).read_text()
        assert f"Injected EIO syncing the legacy binding {label}" in error
        assert "Legacy cleanup binding durability is unresolved" in error
        assert "injected legacy binding fsync failure" in get_json(folder / "cleanup/a.unresolved.json")["reason"]
        (proof / (case + ".inventory.json")).write_text(json.dumps({"before": before, "after": after}, indent=2))

    cli(ROOT, base, "legacy-binding-retry-after-fsync-eio", "reconcile", folder.name)
    assert get_json(folder / "cleanup/a.json")["outcome"] == "cleared"
    assert (folder / "released.json").is_file() and not any(anchor.iterdir())
    assert intent.read_bytes() == original_intent and binding.read_bytes() == original_binding


def legacy_protection():
    base, folder, intent, anchor = legacy_fixture("legacy-unproven")
    # Preserve the marker separately while simulating an unprovable staged directory.
    (anchor / ".managed-qa.json").rename(base / "preserved-generation.json")
    before = inventory(anchor)
    original = intent.read_bytes()
    cli(ROOT, base, "legacy-unproven-refused", "reconcile", folder.name, expected=1)
    assert inventory(anchor) == before and intent.read_bytes() == original
    assert not (folder / "cleanup/a.binding.json").exists() and not (folder / "cleanup/a.json").exists()
    assert not (folder / "released.json").exists()
    assert get_json(folder / "cleanup/a.unresolved.json")["generation"] == get_json(intent)["generation"]

    base, folder, intent, anchor = legacy_fixture("legacy-absent")
    preserved = base / "original-preserved"
    before = inventory(anchor)
    anchor.rename(preserved)
    cli(ROOT, base, "legacy-absent-refused", "reconcile", folder.name, expected=1)
    assert not anchor.exists() and not Path(get_json(intent)["root"]).exists()
    assert inventory(preserved) == before
    assert not (folder / "cleanup/a.binding.json").exists() and not (folder / "released.json").exists()


if __name__ == "__main__":
    steady_state()
    competing_reuse()
    legacy_recovery()
    legacy_binding_durability()
    legacy_protection()
    print("Steady-state reuse and legacy recovery accepted.", flush=True)
