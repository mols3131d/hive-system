"""Run fixed synthetic fixture actions through the existing Hive WSL lifecycle."""

from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
from types import SimpleNamespace
import uuid

from .store import QAError, canonical, digest, encode, lock_file, private, publish, read_json, sync_dir


REPO = Path(__file__).resolve().parents[2]
LIFECYCLE = REPO / "scripts/hive-wsl-qa.py"
EXTRA = REPO / "tests/fixtures/qa-synthetic-scope.sql"
SPEC = importlib.util.spec_from_file_location("hive_qa_manual", LIFECYCLE)
manual = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manual)
ACTOR = "synthetic-hive-qa"


class ProductFailure(Exception):
    """An observed product response differed from the fixed fixture expectation."""


def uuid7():
    millis = int(datetime.now(timezone.utc).timestamp() * 1000)
    random = uuid.uuid4().int
    return str(uuid.UUID(int=(millis << 80) | (7 << 76) | (random & (0xFFF << 64))
                         | (2 << 62) | (random & ((1 << 62) - 1))))


def fixture_ids():
    return {key: uuid7() for key in (
        "area", "project", "revision", "other_area", "other_revision", "issue", "issue_revision",
        "artifact", "artifact_revision",
    )}


def owner_identity():
    return {"boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
            "pid": os.getpid(), "ticks": process_ticks(os.getpid())}


def process_ticks(pid):
    return int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])


def slot_key(base, slug):
    host = Path("/etc/machine-id").read_text().strip()
    return hashlib.sha256(f"{host}\0{base}\0{slug}".encode()).hexdigest()


class Reservations:
    def __init__(self, store, base, slots, run):
        self.store, self.base, self.slots, self.run = store, base, slots, run
        self.paths = {slug: store.reservations / f"{slot_key(base, slug)}.json" for slug in slots.values()}

    @contextmanager
    def acquire(self):
        with ExitStack() as locks:
            for slug, path in sorted(self.paths.items(), key=lambda value: value[1]):
                try:
                    locks.enter_context(lock_file(path.with_suffix(".lock"), create=True, blocking=False))
                except BlockingIOError:
                    record = read_json(path) if path.exists() else {}
                    raise QAError(f"Slot {slug} is locked by {record.get('run', 'an owner publishing its reservation')}.") from None
            yield

    def claim(self, recover=False):
        for slug, path in self.paths.items():
            value = read_json(path) if path.exists() else None
            if recover:
                if value is None or value["run"] != self.run:
                    raise QAError(f"Slot {slug} has no matching unresolved reservation.")
            elif value is not None and not (self.store.runs / value["run"] / "released.json").exists():
                raise QAError(f"Slot {slug} has an unresolved reservation for {value['run']}.")
        if not recover:
            for slug, path in self.paths.items():
                self.store.put(path, {"slug": slug, "run": self.run, "phase": "reserved",
                                      "owner": owner_identity()}, self.run, replace=path.exists())

    def bind(self, slug, scope, generation, identity):
        path = self.paths[slug]
        value = read_json(path)
        self.store.put(path, {**value, "phase": "bound", "scope": scope, "generation": generation,
                              "directory_identity": identity}, self.run, essential=True, replace=True)

class Fixture:
    def __init__(self, base, slug, recorder, reservation, *, existing=False):
        self.slug, self.reservation = slug, reservation
        parent = private(base / "hive-qa-sandboxes", create=not existing)
        self.root = parent / manual.slug(slug)
        self.managed = self.root / ".managed-qa.json"
        self.created = False
        if not self.root.exists() and not existing:
            self.root.mkdir(mode=0o700)
            self.created = True
        private(self.root)
        if self.created:
            self.generation = uuid.uuid4().hex
            publish(self.managed, encode({"format": 1, "generation": self.generation,
                                          "slug": slug, "base": str(base),
                                          "directory_identity": manual.identity(self.root)}))
        else:
            marker = read_json(self.managed)
            if (marker["base"] != str(base) or marker["slug"] != slug
                    or marker["directory_identity"] != manual.identity(self.root)):
                raise QAError("Managed fixture identity or canonical slot changed.")
            self.generation = marker["generation"]
        self.qa = manual.Sandbox(self.root, slug, "managed", record=recorder, fixture=fixture_ids())
        self.recorder = recorder

    def command_lock(self):
        return lock_file(self.root / ".hive-qa.lock", create=True, blocking=False)

    def prepare(self, tools):
        with self.command_lock():
            if self.qa.meta["phase"] == "empty":
                # Bind the intended generation before initializing the store.
                self.bind()
                self.qa.prepare(SimpleNamespace(source_sha=tools["hive_source_sha"],
                                                hive_bin=Path(tools["hive"]), dolt_bin=Path(tools["dolt"])),
                                manual.read_settings(self.root / ".env").get("HIVE_QA_WORK", "sample"),
                                EXTRA.read_text().format(**self.qa.fixture))
            if self.qa.meta["phase"] != "stopped":
                raise QAError(f"Fixture {self.slug} needs verified stop or recovery.")
            self.verify(tools)
            self.bind()
            self.start()

    def bind(self):
        scope = {"workspace_id": self.qa.meta.get("workspace_id"), "workspace_root": str(self.qa.workspace),
                 "records": self.qa.fixture}
        self.reservation.bind(self.slug, scope, self.generation, manual.identity(self.root))

    def verify(self, tools):
        self.qa.validate_paths()
        expected = {"hive": tools["hive_sha256"], "dolt": tools["dolt_sha256"]}
        if self.qa.meta["binary_sha256"] != expected or self.qa.meta["source_sha"] != tools["hive_source_sha"]:
            raise QAError("Installed fixture tools differ from the frozen plan.")

    def reconcile_binding(self, original):
        if (original["generation"] != self.generation
                or original["directory_identity"] != manual.identity(self.root)
                or original["scope"]["workspace_id"] != self.qa.meta.get("workspace_id")
                or original["scope"]["records"] != self.qa.fixture):
            raise QAError("The original fixture generation, records or workspace UUID changed.")

    def start(self):
        settings = manual.read_settings(self.root / ".env")
        port = settings.get("HIVE_QA_PORT")
        try:
            self.qa.start(port)
        except manual.QAError as error:
            if port is not None or "The requested loopback port is unavailable." not in str(error):
                raise
            self.qa.assert_stopped()
            self.qa.save(phase="stopped")
            self.qa.start(None)

    def lifecycle(self, record, temporary):
        with self.command_lock():
            self.qa.record = record
            if self.qa.meta["phase"] in {"running", "starting"}:
                result = self.qa.stop()
            else:
                result = self.qa.assert_stopped()
            self.qa.assert_stopped()
            if temporary:
                self.qa.clean()
                if not shutil.rmtree.avoids_symlink_attacks:
                    raise QAError("Safe fixture cleanup is not supported on this host.")
                # This root is owned by the original reservation and generation.
                shutil.rmtree(self.root)
                sync_dir(self.root.parent)
            return result

    def cli(self, step, args, credentials=None, explicit=False, expected=0):
        target = ["--workspace", self.qa.workspace, *self.qa.target()] if explicit else []
        code, stdout, _ = self.recorder(step, [self.qa.hive, "--json", *args, *target],
                                     self.qa.work, self.qa.env, credentials or self.qa.reader())
        try:
            result = json.loads(stdout)
        except ValueError as error:
            raise QAError(f"{step}: installed Hive returned no valid JSON (exit {code}).") from error
        if expected is not None and (code != expected or result["ok"] != (expected == 0)):
            observed = result.get("error", {}).get("code", code)
            raise ProductFailure(f"{step}: expected exit {expected}, observed {code} ({observed}).")
        if expected is None:
            result["observed_exit"] = code
        return result

    def take_snapshot(self, name):
        show = self.cli(f"{name}-issue", ["issue", "show", self.qa.fixture["issue"]])
        artifacts = self.cli(f"{name}-artifacts", ["artifact", "list", "--scope",
                                                    f"area:{self.qa.fixture['area']}"])
        doctor = self.cli(f"{name}-doctor", ["workspace", "doctor"], explicit=True)
        return {"issue": show["data"], "artifacts": artifacts["data"],
                "committed": doctor["data"]["committed_identity"], "working": doctor["data"]["working_set"]}

    def write_args(self, kind, request, allow=True):
        scope = self.qa.fixture
        area, workspace = scope["area"], self.qa.meta["workspace_id"]
        title = "Synthetic QA created " + kind
        body = b"# Synthetic QA\n\nFixture-only request.\n"
        inputs = private(self.root / "tmp/qa-inputs", create=True)
        body_path = inputs / (request + ".md")
        publish(body_path, body)
        if kind == "artifact":
            fingerprint = [1, "artifact.create", workspace, area, ACTOR, scope["revision"],
                           "report", title, hashlib.sha256(body).hexdigest()]
            flags = ["--kind", "report", "--if-match", f"{area}={scope['revision']}"]
            extra = {"expected_area_revision": scope["revision"]}
        else:
            fingerprint = [1, "issue.create", workspace, area, ACTOR, "task", title,
                           hashlib.sha256(body).hexdigest()]
            flags = ["--type", "task"]
            extra = {}
        compact = json.dumps(fingerprint, ensure_ascii=False, separators=(",", ":")).encode()
        stamp = datetime.now(timezone.utc)
        decision = {"decision": "allow" if allow else "deny", "evidence": {
            "version": 1, "operation": f"{kind}.create", "workspace_id": workspace, "request_id": request,
            "fingerprint": hashlib.sha256(compact).hexdigest(), "actor_ref": ACTOR, "area_id": area,
            "authorization_ref": "synthetic-fixture-approval", "evidence_id": request,
            "revision": "qa-v1", "source_ref": "hive-qa-fixture", "issuer_ref": ACTOR,
            "valid_from": (stamp - timedelta(minutes=1)).isoformat(),
            "expires_at": (stamp + timedelta(hours=1)).isoformat(), "withdrawn": False, **extra,
        }}
        path = inputs / (request + ".json")
        publish(path, encode(decision))
        args = [kind, "create", "--area", area, "--actor", ACTOR, "--title", title,
                "--file", body_path, "--evidence-file", path, "--request-id", request, *flags]
        return args, {"request_id": request, "fingerprint": decision["evidence"]["fingerprint"],
                      "workspace_id": workspace, "area_id": area, "actor": ACTOR,
                      "generation": self.generation, "kind": kind, "body_sha256": hashlib.sha256(body).hexdigest()}


def verify_tools(tools, config_path):
    expected = {"hive", "hive_source_sha", "hive_sha256", "dolt", "dolt_sha256"}
    if set(tools) != expected:
        raise QAError("Supply all five [tools] fields in the selected configuration.")
    result = dict(tools)
    for name in ("hive", "dolt"):
        path = Path(tools[name])
        if not path.is_absolute():
            path = config_path.parent / path
        canonical(path)
        if not path.is_file() or not os.access(path, os.X_OK) or digest(path) != tools[f"{name}_sha256"]:
            raise QAError(f"Approved {name} installation or SHA-256 did not match.")
        result[name] = str(path)
    if not manual.SHA.fullmatch(tools["hive_source_sha"]):
        raise QAError("The installed Hive source must be a full commit SHA.")
    return result
