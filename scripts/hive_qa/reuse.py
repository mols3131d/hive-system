"""Reissue a cleared fixture inode after its previous run releases it."""

from contextlib import ExitStack, contextmanager
import os
import re

from .cleanup import CLEANUP_TAG, REUSE_CLAIM, bind_generation, directory_fd, lookup, no_reuse_claim, owned_tree, stamp
from .store import QAError, encode, lock_file, now, private, read_json, rename_new, write_all


HOLDER = re.compile(r"\.cleanup-(qa-[0-9a-f]{20})-([ab])")


def verify_parents(source, source_fd, holding, holding_fd):
    if stamp(source.lstat()) != stamp(os.fstat(source_fd)) or stamp(holding.lstat()) != stamp(os.fstat(holding_fd)):
        raise QAError("Fixture parent was moved or replaced during allocation.")


def cleared_claim(store, holding, name, holding_fd):
    match = HOLDER.fullmatch(name)
    if match is None:
        return None
    run, target = match.groups()
    folder = store.runs / run
    record = folder / "cleanup" / f"{target}.json"
    if not (folder / "released.json").is_file() or not record.is_file():
        return None
    source = read_json(record)
    if (source.get("reusable") is not True or source.get("outcome") != "cleared"
            or source.get("run") != run or source.get("target") != target
            or source.get("quarantine") != str(holding / name)
            or source.get("holding_identity") != stamp(os.fstat(holding_fd))):
        return None
    return source


def write_marker(fd, base, slug, generation):
    identity = stamp(os.fstat(fd))
    marker = os.open(".managed-qa.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=fd)
    with os.fdopen(marker, "wb", buffering=0) as stream:
        write_all(stream, encode({"format": 1, "generation": generation, "slug": slug,
                                  "base": str(base), "directory_identity": identity}))
        os.fsync(stream.fileno())
    os.fsync(fd)


@contextmanager
def available_inode(name, holding_fd, claim):
    with ExitStack() as opened:
        try:
            fd = opened.enter_context(directory_fd(name, parent_fd=holding_fd, identity=claim["directory_identity"]))
            bind_generation(fd, claim["generation"])
            available = no_reuse_claim(fd) and not os.listdir(fd)
        except (OSError, QAError):
            yield None
            return
        yield fd if available else None


def create_managed_slot(base, root, generation, reservation):
    store = reservation.store
    source = private(root.parent)
    holding = private(base / ".hive-qa-cleanup", create=True)
    slot = read_json(reservation.paths[root.name])
    if slot["run"] != reservation.run or slot["slug"] != root.name or slot["phase"] != "reserved":
        raise QAError("Directory allocation requires the current slot reservation.")
    with lock_file(holding / ".pool.lock", create=True):
        with directory_fd(source) as source_fd, directory_fd(holding) as holding_fd:
            verify_parents(source, source_fd, holding, holding_fd)
            for name in sorted(os.listdir(holding_fd)):
                claim = cleared_claim(store, holding, name, holding_fd)
                if claim is None:
                    continue
                with available_inode(name, holding_fd, claim) as fd:
                    if fd is None:
                        continue
                    reuse_inode(base, root, generation, reservation, source_fd, holding, holding_fd, name, fd, claim)
                    return
            os.mkdir(root.name, mode=0o700, dir_fd=source_fd)
            with directory_fd(root.name, parent_fd=source_fd) as fd:
                write_marker(fd, base, root.name, generation)
            os.fsync(source_fd)
            verify_parents(source, source_fd, holding, holding_fd)


def reuse_inode(base, root, generation, reservation, source_fd, holding, holding_fd, name, fd, claim):
    store = reservation.store
    evidence = private(store.runs / reservation.run / "reuse", create=True)
    identity = claim["directory_identity"]
    intent = {"from_run": claim["run"], "from_target": claim["target"], "from_generation": claim["generation"],
              "from_workspace_id": claim["workspace_id"], "from_path": str(holding / name),
              "directory_identity": identity, "run": reservation.run, "slug": root.name,
              "root": str(root), "generation": generation, "timestamp": now()}
    store.put(evidence / f"{root.name}.json", intent, reservation.run)
    lease = f"{reservation.run}/{root.name}/{generation}".encode("ascii")
    os.setxattr(fd, REUSE_CLAIM, lease, flags=os.XATTR_CREATE)
    os.fsync(fd)

    verify_parents(root.parent, source_fd, holding, holding_fd)
    if lookup(source_fd, root.name) is not None or not owned_tree(holding_fd, name, identity) or os.listdir(fd):
        raise QAError("The released fixture directory changed before reuse.")
    bind_generation(fd, claim["generation"])
    rename_new(name, root.name, source_fd=holding_fd, destination_fd=source_fd)
    os.fsync(holding_fd)
    os.fsync(source_fd)

    verify_parents(root.parent, source_fd, holding, holding_fd)
    if not owned_tree(source_fd, root.name, identity) or lookup(holding_fd, name) is not None or os.listdir(fd):
        raise QAError("The fixture directory changed during reuse.")
    bind_generation(fd, claim["generation"])
    if os.getxattr(fd, REUSE_CLAIM) != lease:
        raise QAError("The fixture reuse claim changed.")
    os.setxattr(fd, CLEANUP_TAG, generation.encode("ascii"), flags=os.XATTR_REPLACE)
    write_marker(fd, base, root.name, generation)
    verify_parents(root.parent, source_fd, holding, holding_fd)
    if not owned_tree(source_fd, root.name, identity):
        raise QAError("The reused fixture directory was moved after allocation.")
    os.removexattr(fd, REUSE_CLAIM)
    os.fsync(fd)
