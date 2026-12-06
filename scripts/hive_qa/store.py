"""Durable local QA results, capacity admission and explicit evidence retention."""

from contextlib import contextmanager
import ctypes
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tomllib
import uuid


MIB = 1024 * 1024
DAY = 86400
DEFAULTS = {"capacity_mib": 1024, "private_raw_retention_days": 7,
            "shareable_copy_retention_days": 30}
LIMITS = {"capacity_mib": 1048576, "private_raw_retention_days": 3650,
          "shareable_copy_retention_days": 3650}
# One bounded intent and two outcome slots (confirmation and failure).
DELETE_RECORD = 2048
DELETE_BUDGET = 3 * DELETE_RECORD
RUN_RESERVE = 384 * 1024
FINISH_RESERVE = 64 * 1024
ID = re.compile(r"[a-z0-9][a-z0-9_.-]{0,79}")


class QAError(Exception):
    """A local input, capacity, ownership or recording error."""


def now():
    return datetime.now(timezone.utc).timestamp()


def encode(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()


def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def identifier(value):
    if not ID.fullmatch(value):
        raise QAError("Invalid QA identifier.")
    return value


def canonical(path):
    if not path.is_absolute() or path.resolve() != path:
        raise QAError(f"Expected an absolute path without traversal or symlinks: {path}")
    return path


def within(root, relative):
    path = canonical(root / relative)
    if Path(relative).is_absolute() or not path.is_relative_to(root):
        raise QAError("Result path leaves its run directory.")
    return path


def private(path, create=False):
    canonical(path)
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise QAError(f"Expected a private directory owned by this user: {path}")
    return path


def read_json(path):
    canonical(path)
    return json.loads(path.read_bytes())


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_all(file, contents):
    remaining = memoryview(contents)
    while remaining:
        written = file.write(remaining)
        if not isinstance(written, int) or not 0 < written <= len(remaining):
            raise OSError(errno.EIO, "Evidence write made no valid progress")
        remaining = remaining[written:]


def rename_new(source, destination, *, source_fd=None, destination_fd=None):
    """Publish without overwriting or creating two names for the staged bytes."""
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    at_fdcwd = -100
    rename_noreplace = 1
    if rename(at_fdcwd if source_fd is None else source_fd, os.fsencode(source),
              at_fdcwd if destination_fd is None else destination_fd, os.fsencode(destination), rename_noreplace):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(destination))


def publish(path, contents, replace=False):
    """Make an entire new file durable. A failed publication leaves evidence."""
    canonical(path)
    stage = path.with_name(f".{path.name}.{uuid.uuid4().hex}.stage")
    with stage.open("xb", buffering=0) as file:
        write_all(file, contents)
        file.flush()
        os.fsync(file.fileno())
    if replace:
        stage.replace(path)
    else:
        try:
            rename_new(stage, path)
        except FileExistsError:
            stage.unlink()
            sync_dir(path.parent)
            raise
    sync_dir(path.parent)


@contextmanager
def lock_file(path, create=False, blocking=True):
    flags = os.O_RDWR | os.O_NOFOLLOW
    if create:
        flags |= os.O_CREAT
    fd = os.open(path, flags | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise QAError(f"Invalid QA lock file: {path}")
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        if path.stat(follow_symlinks=False).st_ino != info.st_ino:
            raise QAError(f"Lock replaced while opening: {path}")
        yield
    finally:
        os.close(fd)


def config(path, explicit):
    canonical(path)
    try:
        with path.open("rb") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise QAError("QA config must be a user-owned regular file without group/other write access.")
            raw = file.read(64 * 1024 + 1)
    except FileNotFoundError:
        if explicit:
            raise QAError(f"QA configuration does not exist: {path}") from None
        raw = b""
    if len(raw) > 64 * 1024:
        raise QAError("QA configuration is larger than 64 KiB.")
    data = tomllib.loads(raw.decode())
    if set(data) - {"results", "tools", "qa"}:
        raise QAError("Unknown QA configuration table.")
    results = data.get("results", {})
    tools = data.get("tools", {})
    defaults = data.get("qa", {})
    if not isinstance(results, dict) or set(results) - DEFAULTS.keys():
        raise QAError("Unknown result policy key.")
    if not isinstance(tools, dict) or set(tools) - {"hive", "hive_sha256", "hive_source_sha", "dolt", "dolt_sha256"}:
        raise QAError("Unknown tool key.")
    if not isinstance(defaults, dict) or set(defaults) - {"suite"}:
        raise QAError("Unknown QA default.")
    if any(not isinstance(value, str) for value in (*tools.values(), *defaults.values())):
        raise QAError("QA defaults and tools must use strings.")
    values = {**DEFAULTS, **results}
    for key, value in values.items():
        if type(value) is not int or not 1 <= value <= LIMITS[key]:
            raise QAError(f"Invalid result policy value: {key}")
    policy = {"schema": 1, "config_path": str(path), "config_sha256": hash_bytes(raw),
              "capacity_bytes": values["capacity_mib"] * MIB, "deletion_budget": DELETE_BUDGET,
              "private_raw_seconds": values["private_raw_retention_days"] * DAY,
              "shareable_copy_seconds": values["shareable_copy_retention_days"] * DAY}
    return policy, tools, defaults


def file_bytes(path):
    total = 0
    for directory, dirs, files in os.walk(path, followlinks=False):
        for name in (*dirs, *files):
            item = Path(directory) / name
            info = item.lstat()
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
            elif not stat.S_ISDIR(info.st_mode):
                raise QAError(f"Unexpected entry in the managed results: {item}")
    return total


class Store:
    def __init__(self, base, config_path, explicit, create=False):
        self.root = base / "hive-qa-results"
        self.policy_path = self.root / "policy.json"
        self.config_path = config_path
        self.explicit = explicit
        if create:
            config(config_path, explicit)
        private(self.root, create)
        if create:
            with lock_file(self.root / ".lock", create=True):
                if not self.policy_path.exists():
                    if any(path.name != ".lock" for path in self.root.iterdir()):
                        raise QAError("Refusing to adopt an existing results directory.")
                    self.adopt(config(config_path, explicit)[0], initial=True)
                for name in ("runs", "reservations", "retention"):
                    private(self.root / name, create=True)
        self.runs = private(self.root / "runs")
        self.reservations = private(self.root / "reservations")
        self.retention = private(self.root / "retention")

    def lock(self):
        return lock_file(self.root / ".lock")

    def policy(self):
        effective = read_json(self.policy_path)
        if effective["config_path"] != str(self.config_path):
            raise QAError("This results root is bound to a different configuration path.")
        return effective

    def obligations(self):
        reserves = {}
        for marker in (self.root / "runs").glob("*/budget.json"):
            value = read_json(marker)
            if value["active"] and not (marker.parent / "released.json").exists():
                reserves[marker.parent.name] = max(0, value["bytes"] - file_bytes(marker.parent))
        retention = self.root / "retention"
        used = sum(path.stat().st_size for path in retention.glob("*") if path.is_file())
        return reserves, max(0, DELETE_BUDGET - used), used

    def capacity(self):
        effective = self.policy()
        error = None
        try:
            requested = config(self.config_path, self.explicit)[0]
        except (QAError, OSError, ValueError) as problem:
            requested = None
            error = str(problem)
        used = file_bytes(self.root)
        reserves, standing, in_progress = self.obligations()
        required = used + sum(reserves.values()) + standing
        if requested is not None and any(requested[key] != effective[key] for key in requested):
            required += len(encode({**requested, "adopted": now()}))
        return {"effective": effective, "requested": requested, "used": used,
                "run_reserved": sum(reserves.values()), "retention_reserved": standing,
                "retention_in_progress": in_progress, "minimum_capacity_mib": (required + MIB - 1) // MIB,
                "deferred": requested is None or requested["capacity_bytes"] < required,
                "config_error": error}

    def adopt(self, requested, initial=False):
        content = encode({**requested, "adopted": now()})
        reserves, standing, _ = self.obligations()
        if file_bytes(self.root) + sum(reserves.values()) + standing + len(content) > requested["capacity_bytes"]:
            raise QAError("Requested capacity cannot hold the files, active reserves and deletion budget.")
        publish(self.policy_path, content, replace=not initial)

    def gate(self, size, run=None, essential=False, add_reserve=0):
        effective = self.policy()
        if not essential:
            current = self.capacity()
            if current["deferred"]:
                raise QAError(f"Results policy deferred (minimum {current['minimum_capacity_mib']} MiB): "
                              f"{current['config_error'] or 'files and reservations exceed requested capacity'}")
            requested = current["requested"]
            if any(requested[key] != effective[key] for key in requested):
                self.adopt(requested)
                effective = self.policy()
        reserves, standing, _ = self.obligations()
        own = reserves.get(run, 0)
        spendable = own if essential else max(0, own - FINISH_RESERVE)
        needed = file_bytes(self.root) + sum(reserves.values()) + standing + max(0, size - spendable) + add_reserve
        if needed > effective["capacity_bytes"]:
            raise QAError(f"Result capacity exhausted: need {needed} bytes, effective {effective['capacity_bytes']} bytes.")
        return effective

    def start_run(self, run, make_manifest):
        directory = self.runs / identifier(run)
        with self.lock():
            effective = self.gate(0)
            manifest = encode(make_manifest(effective))
            # The initial immutable files must also fit before any publication.
            minimum = len(manifest) + FINISH_RESERVE + len(encode({"active": True, "bytes": len(manifest) + FINISH_RESERVE}))
            reserve = max(RUN_RESERVE, minimum)
            self.gate(0, add_reserve=reserve)
            directory.mkdir(mode=0o700)
            budget = directory / "budget.json"
            publish(budget, encode({"active": True, "bytes": reserve}))
            publish(directory / "manifest.json", manifest)
        return directory

    def put(self, path, value, run=None, *, essential=False, replace=False):
        content = encode(value)
        with self.lock():
            self.gate(len(content), run, essential)
            publish(path, content, replace=replace)

    def append(self, file, content, run, essential=False):
        with self.lock():
            self.gate(len(content), run, essential)
            write_all(file, content)

    def release(self, run):
        self.put(self.runs / run / "budget.json", {"active": False, "bytes": 0},
                 run, essential=True, replace=True)

    def deletion_records(self, run):
        return [read_json(path) for path in (self.runs / run / "deletions").glob("*.json")]

    def protect_reason(self, run):
        folder = self.runs / run
        if (folder / "pinned.json").exists():
            return "pinned"
        if not (folder / "released.json").exists():
            return "active or unresolved"
        return None

    def prune_candidates(self, run_ids, when=None):
        when = now() if when is None else when
        for run in run_ids:
            folder = self.runs / run
            protected = self.protect_reason(run)
            for metadata in folder.glob("**/evidence.json"):
                for item in read_json(metadata):
                    path = folder / item["path"]
                    if not path.is_file():
                        continue
                    reason = protected
                    if item["expires"] > when:
                        reason = reason or "not expired"
                    yield {**item, "run": run, "protected": reason}

    def prune(self, evidence_id, when=None):
        with self.lock():
            if any(self.retention.iterdir()):
                raise QAError("An incomplete evidence deletion protects the standing budget.")
            items = self.prune_candidates((folder.name for folder in self.runs.iterdir()
                                           if (folder / "manifest.json").exists()), when=when)
            candidate = next((item for item in items if item["id"] == evidence_id), None)
            if candidate is None or candidate["protected"]:
                raise QAError(f"Evidence is unavailable or protected: {evidence_id}")
            run = candidate["run"]
            target = within(self.runs / run, candidate["path"])
            info = target.stat()
            if info.st_nlink != 1 or info.st_size != candidate["length"] or digest(target) != candidate["sha256"]:
                raise QAError("Evidence file identity changed.")
            policy = self.policy()
            note = {"evidence": evidence_id, "run": run, "path": candidate["path"],
                    "sha256": candidate["sha256"], "length": info.st_size, "device": info.st_dev,
                    "inode": info.st_ino, "policy": policy["config_sha256"], "grade": candidate["grade"],
                    "reason": "retention expired", "timestamp": now()}
            intended = encode({**note, "state": "unconfirmed"})
            confirmed = encode({**note, "state": "expired"})
            if max(len(intended), len(confirmed)) > DELETE_RECORD:
                raise QAError("Deletion metadata exceeds its schema bound.")
            stats = self.capacity()
            needed = stats["used"] + stats["run_reserved"] + DELETE_BUDGET + len(confirmed) - info.st_size
            if needed > policy["capacity_bytes"]:
                raise QAError("Deleting this file would not replenish the standing deletion budget.")
            records = private(self.runs / run / "deletions", create=True)
            intent = self.retention / "intent.json"
            ready = self.retention / "confirmation"
            try:
                with ready.open("xb") as file:
                    os.posix_fallocate(file.fileno(), 0, len(confirmed))
                    write_all(file, confirmed)
                    file.flush()
                    os.fsync(file.fileno())
                publish(intent, intended)
                # The contents and namespace identity are checked again at removal.
                current = target.stat(follow_symlinks=False)
                if ((current.st_dev, current.st_ino, current.st_size) != (info.st_dev, info.st_ino, info.st_size)
                        or digest(target) != candidate["sha256"]):
                    raise QAError("Evidence was replaced before removal.")
                target.unlink()
                sync_dir(target.parent)
                rename_new(ready, records / f"{evidence_id}.json")
                sync_dir(records)
                intent.unlink()
                sync_dir(self.retention)
            except OSError as error:
                if error.errno == errno.ENOSPC:
                    available = os.statvfs(self.root)
                    raise QAError("Evidence deletion needs filesystem blocks or inodes. "
                                  f"Available blocks {available.f_bavail}, inodes {available.f_favail}. "
                                  "Preserved the deletion records for explicit reconciliation.") from error
                raise
            return note

    def reconcile_deletion(self):
        with self.lock():
            intent = self.retention / "intent.json"
            ready = self.retention / "confirmation"
            if not intent.exists():
                if ready.exists():
                    # No durable deletion intent means removal cannot have started.
                    if any(self.retention.glob("*.stage")):
                        raise QAError("Inspect incomplete intent publication before releasing the deletion budget.")
                    ready.unlink()
                    sync_dir(self.retention)
                return {"state": "no-confirmed-intent"}
            note = read_json(intent)
            run = self.runs / identifier(note["run"])
            destination = run / "deletions" / f"{identifier(note['evidence'])}.json"
            source = within(run, note["path"])
            if destination.exists():
                sync_dir(destination.parent)
            elif source.is_file() and digest(source) == note["sha256"]:
                # The intended original still exists. There was no completed deletion.
                pass
            else:
                return {"state": "unconfirmed", "intent": note}
            ready.unlink(missing_ok=True)
            intent.unlink()
            sync_dir(self.retention)
            return {"state": "resolved", "intent": note}
