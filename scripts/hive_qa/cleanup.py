"""Retire an exactly bound, stopped sandbox under the run's slot reservation."""

import shutil
import stat
from pathlib import Path

from .fixture import manual
from .store import QAError, canonical, now, private, read_json, rename_new, sync_dir


def intent_path(folder, target):
    return folder / "cleanup" / f"{target}.intent.json"


def expected_binding(base, reservation, target, temporary):
    slug = reservation.slots[target]
    original = read_json(reservation.paths[slug])
    parent = canonical(base / "hive-qa-sandboxes")
    root = parent / manual.slug(slug)
    workspace = root / ".local/share/hive-qa/workspace"
    if (original["run"] != reservation.run or original["slug"] != slug or original["phase"] != "bound"
            or original["scope"]["workspace_root"] != str(workspace) or not original["scope"]["workspace_id"]):
        raise QAError("Cleanup requires the original bound slot and Workspace.")
    return {"run": reservation.run, "target": target, "slug": slug, "root": str(root),
            "generation": original["generation"], "directory_identity": original["directory_identity"],
            "workspace_id": original["scope"]["workspace_id"], "temporary": temporary,
            "quarantine": str(parent / f".cleanup-{reservation.run}-{target}")}


def owned_tree(path, identity):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode) or [info.st_dev, info.st_ino] != identity:
        raise QAError(f"Cleanup found a replaced or protected directory: {path}")
    return True


def record_intent(store, folder, binding, fixture, recorder):
    fixture.qa.record = recorder
    if fixture.qa.meta["phase"] in {"running", "starting"}:
        stop = fixture.qa.stop()
        if stop.get("process_exit") != "pidfd_verified":
            raise QAError("Cleanup requires a verified process exit.")
    else:
        stop = None
    stopped = fixture.qa.assert_stopped()
    if not fixture.qa.meta.get("stop_verified"):
        raise QAError("Cleanup requires a recorded Hive pidfd-verified stop.")
    intent = {**binding, "stop": stop, "stopped": stopped, "stop_verified": True, "timestamp": now()}
    store.put(intent_path(folder, binding["target"]), intent, binding["run"], essential=True)


def finish_cleanup(base, store, folder, reservation, target, temporary, fixture, recorder):
    directory = private(folder / "cleanup", create=True)
    path = intent_path(folder, target)
    done = directory / f"{target}.json"
    binding = expected_binding(base, reservation, target, temporary)
    if not path.exists():
        if fixture is None or done.exists():
            raise QAError("Missing original stopped fixture or cleanup intent.")
        with fixture.command_lock():
            fixture.reconcile_binding(read_json(reservation.paths[fixture.slug]))
            record_intent(store, folder, binding, fixture, recorder)

    intent = read_json(path)
    if any(intent.get(key) != value for key, value in binding.items()) or not intent.get("stop_verified"):
        raise QAError("Cleanup intent does not match the original reservation and stop proof.")
    root, quarantine = (canonical(Path(binding[key])) for key in ("root", "quarantine"))
    identity = binding["directory_identity"]
    present = owned_tree(root, identity)
    staged = owned_tree(quarantine, identity)
    if not temporary:
        if staged or not present:
            raise QAError("A retained named sandbox was moved or removed.")
        outcome = "retained"
    else:
        if staged and present:
            raise QAError("Both the original and staged fixture paths are occupied.")
        if done.exists() and (staged or present):
            raise QAError("A confirmed cleanup path became occupied.")
        if present:
            if fixture is None:
                raise QAError("The live cleanup target needs exact fixture verification.")
            with fixture.command_lock():
                fixture.reconcile_binding(read_json(reservation.paths[fixture.slug]))
                fixture.qa.record = recorder
                fixture.qa.assert_stopped()
                rename_new(root, quarantine)
            sync_dir(root.parent)
            staged = True
        if staged:
            if not shutil.rmtree.avoids_symlink_attacks:
                raise QAError("Safe fixture cleanup is not supported on this host.")
            shutil.rmtree(quarantine)
        if owned_tree(root, identity) or owned_tree(quarantine, identity):
            raise QAError("Cleanup could not confirm that the original fixture was removed.")
        sync_dir(root.parent)
        outcome = "removed" if staged else "already-absent"
    if not done.exists():
        store.put(done, {**binding, "outcome": outcome, "timestamp": now()}, binding["run"], essential=True)
    else:
        confirmation = read_json(done)
        if any(confirmation.get(key) != value for key, value in binding.items()):
            raise QAError("Cleanup confirmation belongs to a different fixture.")
