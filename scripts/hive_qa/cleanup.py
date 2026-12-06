"""Retire an exactly bound, stopped sandbox under the run's slot reservation."""

from contextlib import contextmanager
import os
from pathlib import Path
import stat

from .fixture import manual
from .store import QAError, canonical, now, private, read_json, rename_new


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
            "quarantine": str(base / ".hive-qa-cleanup" / f".cleanup-{reservation.run}-{target}")}


def stamp(info):
    return [info.st_dev, info.st_ino]


def lookup(parent_fd, name):
    try:
        return os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def owned_tree(parent_fd, name, identity):
    info = lookup(parent_fd, name)
    if info is None:
        return False
    if not stat.S_ISDIR(info.st_mode) or stamp(info) != identity:
        raise QAError(f"Cleanup found a replaced or protected directory: {name}")
    return True


@contextmanager
def directory_fd(path, *, parent_fd=None, identity=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or (identity is not None and stamp(info) != identity):
            raise QAError(f"Cleanup could not bind the original directory: {path}")
        yield fd
    finally:
        os.close(fd)


def drain_tree(fd, verify):
    """Delete entries beneath the pinned inode without reopening it by name."""
    verify()
    device = os.fstat(fd).st_dev
    with os.scandir(fd) as scan:
        entries = [(entry.name, entry.inode()) for entry in scan]
    for name, inode in entries:
        verify()
        info = lookup(fd, name)
        if info is None or info.st_ino != inode or info.st_dev != device or info.st_uid != os.getuid():
            raise QAError(f"Cleanup found a changed or foreign entry: {name}")
        if stat.S_ISDIR(info.st_mode):
            identity = stamp(info)
            with directory_fd(name, parent_fd=fd, identity=identity) as child:
                def verify_child():
                    verify()
                    if not owned_tree(fd, name, identity):
                        raise QAError(f"Cleanup entry was moved: {name}")

                drain_tree(child, verify_child)
                verify_child()
                # This name is below the pinned root. rmdir cannot traverse a
                # substituted, nonempty directory.
                os.rmdir(name, dir_fd=fd)
                if os.fstat(child).st_nlink:
                    raise QAError(f"Cleanup directory was renamed before removal: {name}")
        else:
            verify()
            current = lookup(fd, name)
            if current is None or stamp(info) != stamp(current):
                raise QAError(f"Cleanup entry was replaced: {name}")
            os.unlink(name, dir_fd=fd)
    verify()
    if os.listdir(fd):
        raise QAError("Cleanup directory gained entries during removal.")
    os.fsync(fd)


def record_intent(store, folder, binding, fixture, recorder, parents):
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
    intent = {**binding, "parents": parents, "stop": stop, "stopped": stopped, "stop_verified": True,
              "timestamp": now()}
    store.put(intent_path(folder, binding["target"]), intent, binding["run"], essential=True)


def finish_cleanup(base, store, folder, reservation, target, temporary, fixture, recorder):
    directory = private(folder / "cleanup", create=True)
    path = intent_path(folder, target)
    done = directory / f"{target}.json"
    unresolved = directory / f"{target}.unresolved.json"
    binding = expected_binding(base, reservation, target, temporary)
    intent = read_json(path) if path.exists() else None
    root, quarantine = (Path(binding[key]) for key in ("root", "quarantine"))
    if intent is not None and intent.get("quarantine") == str(root.parent / quarantine.name):
        # Keep interrupted intents from the previous layout readable.
        quarantine = root.parent / quarantine.name
        binding["quarantine"] = str(quarantine)
    identity = binding["directory_identity"]
    source = canonical(root.parent)
    holding = private(quarantine.parent, create=intent is None)
    with directory_fd(source) as source_fd, directory_fd(holding) as holding_fd:
        parents = {"source": stamp(os.fstat(source_fd)), "holding": stamp(os.fstat(holding_fd))}

        def verify_parents():
            if (stamp(source.lstat()) != parents["source"] or stamp(holding.lstat()) != parents["holding"]):
                raise QAError("Cleanup parent was moved or replaced.")

        verify_parents()
        if intent is None:
            if fixture is None or done.exists():
                raise QAError("Missing original stopped fixture or cleanup intent.")
            with fixture.command_lock():
                fixture.reconcile_binding(read_json(reservation.paths[fixture.slug]))
                record_intent(store, folder, binding, fixture, recorder, parents)
            intent = read_json(path)
        if (any(intent.get(key) != value for key, value in binding.items()) or not intent.get("stop_verified")
                or intent.get("parents", parents) != parents):
            raise QAError("Cleanup intent does not match the original reservation, parents and stop proof.")
        try:
            present = owned_tree(source_fd, root.name, identity)
            staged = owned_tree(holding_fd, quarantine.name, identity)
            if not (present or staged) and ("parents" not in intent or unresolved.exists()):
                raise QAError("An absent path cannot resolve this cleanup intent without the original directory.")
            outcome = clean_bound(root, quarantine, source_fd, holding_fd, identity, verify_parents,
                                  present, staged, done.exists(), fixture, reservation, recorder, temporary)
            verify_parents()
            if outcome == "cleared" and (lookup(source_fd, root.name) is not None
                                        or not owned_tree(holding_fd, quarantine.name, identity)):
                raise QAError("Cleanup location changed before confirmation.")
        except (QAError, OSError) as error:
            if not unresolved.exists():
                store.put(unresolved, {"generation": binding["generation"], "reason": str(error)[:1000],
                                       "timestamp": now()}, binding["run"], essential=True)
            raise
        if not done.exists():
            store.put(done, {**binding, "outcome": outcome, "timestamp": now()}, binding["run"], essential=True)
        else:
            confirmation = read_json(done)
            if any(confirmation.get(key) != value for key, value in binding.items()):
                raise QAError("Cleanup confirmation belongs to a different fixture.")


def clean_bound(root, quarantine, source_fd, holding_fd, identity, verify_parents,
                present, staged, confirmed, fixture, reservation, recorder, temporary):
    if not temporary:
        if staged or not present:
            raise QAError("A retained named sandbox was moved or removed.")
        return "retained"
    if staged and present:
        raise QAError("Both the original and staged fixture paths are occupied.")
    if confirmed and present:
        raise QAError("A confirmed cleanup path became occupied.")

    def clear(fd):
        def verify():
            verify_parents()
            if (lookup(source_fd, root.name) is not None
                    or not owned_tree(holding_fd, quarantine.name, identity)
                    or stamp(os.fstat(fd)) != identity):
                raise QAError("The original cleanup directory is no longer at its reserved location.")

        if confirmed:
            verify()
            if os.listdir(fd):
                raise QAError("A confirmed cleanup directory gained entries.")
        else:
            drain_tree(fd, verify)
        verify()
        return "cleared"

    if present:
        if fixture is None:
            raise QAError("The live cleanup target needs exact fixture verification.")
        with directory_fd(root.name, parent_fd=source_fd, identity=identity) as fd:
            with fixture.command_lock():
                fixture.reconcile_binding(read_json(reservation.paths[fixture.slug]))
                fixture.qa.record = recorder
                fixture.qa.assert_stopped()
                verify_parents()
                if not owned_tree(source_fd, root.name, identity):
                    raise QAError("The original directory was moved before quarantine.")
                rename_new(root.name, quarantine.name, source_fd=source_fd, destination_fd=holding_fd)
            os.fsync(source_fd)
            os.fsync(holding_fd)
            return clear(fd)
    if staged:
        with directory_fd(quarantine.name, parent_fd=holding_fd, identity=identity) as fd:
            # Linux rmdir resolves its target by name. Retain the verified,
            # empty root outside the sandbox collection.
            return clear(fd)
    if lookup(source_fd, root.name) is not None or lookup(holding_fd, quarantine.name) is not None:
        raise QAError("An absent cleanup path was repopulated during verification.")
    os.fsync(source_fd)
    os.fsync(holding_fd)
    return "already-absent"
