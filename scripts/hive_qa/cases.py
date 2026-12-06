"""Versioned catalog and deterministic installed CLI assertions."""

import json
from pathlib import Path
import tomllib
import uuid

from .fixture import EXTRA, LIFECYCLE, ProductFailure, manual
from .store import QAError, digest, encode, hash_bytes, identifier


CATALOG = LIFECYCLE.parent / "hive_qa/catalog.toml"


def require(condition, expectation):
    if not condition:
        raise ProductFailure(expectation)


class Cases:
    def __init__(self, fixtures, record, store, run, folder):
        self.fixtures, self.record, self.store, self.run, self.folder = fixtures, record, store, run, folder
        for fixture in fixtures.values():
            fixture.recorder = record
            fixture.qa.record = record

    def saved(self, variant):
        fixture = self.fixtures[variant]
        scope = fixture.qa.fixture
        issue = fixture.cli("issue-saved", ["issue", "show", "#1"])
        artifact = fixture.cli("artifact-saved", ["artifact", "show", scope["artifact"],
                                                   "--scope", f"area:{scope['area']}"])
        listed = fixture.cli("artifacts-saved", ["artifact", "list", "--scope", f"area:{scope['area']}"])
        require(issue["data"]["issue"]["id"] == scope["issue"], "Saved scope selected the wrong Issue.")
        require(scope["artifact"] in json.dumps(artifact["data"]), "Saved scope selected the wrong Artifact.")
        require(scope["artifact"] in json.dumps(listed["data"]), "Saved scope Artifacts omitted the fixture record.")
        other = self.fixtures["b" if variant == "a" else "a"]
        refusal = fixture.cli("other-issue", ["issue", "show", other.qa.fixture["issue"]], expected=3)
        require(refusal["error"]["code"] == "NOT_FOUND", "A/B Issue scope was not isolated.")

    def partial(self, _variant):
        fixture = self.fixtures["a"]
        scope = fixture.qa.fixture
        for name, args in (
            ("issue", ["issue", "show", "#1"]),
            ("artifact", ["artifact", "show", scope["artifact"], "--scope", f"area:{scope['area']}"]),
        ):
            original = fixture.cli(f"{name}-saved", args)
            partial = fixture.cli(f"{name}-partial", [*args, "--database", "db"])
            require(original["data"] == partial["data"], f"{name}: partial override changed the selected record.")

    def restart(self, _variant):
        fixture = self.fixtures["a"]
        first = fixture.qa.status()
        old_reader = fixture.qa.reader()
        with fixture.command_lock():
            stopped = fixture.qa.stop()
            stale = fixture.cli("stale-runtime", ["workspace", "status"], credentials=old_reader,
                                explicit=True, expected=7)
            fixture.start()
        after = fixture.qa.status()
        require(stopped["process_exit"] == "pidfd_verified", "Runtime exit was not verified.")
        require(first["hive"]["committed_identity"] == after["hive"]["committed_identity"],
                "Restart changed committed workspace identity.")
        require(stale["error"]["code"] in {"AUTHORITY_UNVERIFIED", "IO_ERROR", "RUNTIME_UNAVAILABLE"},
                "The stopped launch endpoint was not refused with a runtime error.")
        fixture.cli("fresh-reader", ["issue", "show", "#1"])

    def refuse(self, mode):
        a, b = self.fixtures["a"], self.fixtures["b"]
        before = [fixture.take_snapshot("before-" + fixture.slug) for fixture in (a, b)]
        args, intent = a.write_args("issue", str(uuid.uuid4()), allow=mode == "wrong_target")
        self.store.put(self.folder / "write-intent.json", {**intent, "purpose": mode}, self.run)
        if mode == "wrong_target":
            modifiers = ["--workspace-id", b.qa.meta["workspace_id"], "--port", b.qa.meta["port"], "--database", "db"]
        else:
            modifiers = []
        result = a.cli("write-rejected", [*args, *modifiers], expected=None)
        if mode == "denied":
            role = a.cli("drone-issue-rejected", ["--agent", *args], expected=6)
            require(role["error"]["code"] == "UNAUTHORIZED", "Drone Issue creation did not return UNAUTHORIZED.")
        after = [fixture.take_snapshot("after-" + fixture.slug) for fixture in (a, b)]
        require(result["observed_exit"] == 7 and result.get("error", {}).get("code") == "AUTHORITY_UNVERIFIED",
                "Expected AUTHORITY_UNVERIFIED and exit 7.")
        require(all(state["working"]["staged"] == state["working"]["working"] == "clean" for state in before),
                "The baseline lacked a clean, observed working set.")
        require(before == after, "A/B records, commit or working state changed on rejection.")

    def replay(self, kind):
        fixture = self.fixtures["a"]
        selector = "#2" if kind == "issue" else None
        args, intent = fixture.write_args(kind, str(uuid.uuid4()))
        args = ["--agent", "--agent-role", "overlord", *args]
        self.store.put(self.folder / "write-intent.json", {**intent, "purpose": "replay", "selector": selector},
                       self.run)
        first = fixture.cli(f"{kind}-create", args)
        repeated = fixture.cli(f"{kind}-replay", args)
        a, b = first["data"], repeated["data"]
        require(a["outcome"] == "confirmed" and b["outcome"] == "replayed",
                "Expected a confirmed write followed by a replay.")
        require(a["result"] == b["result"] and a["confirmed_commit"] == b["confirmed_commit"],
                "Replay did not reuse the original result and confirmed commit.")
        if kind == "issue":
            read = fixture.cli("read-created", ["issue", "show", a["result"]["issue_id"]])
            require(read["data"]["issue"]["revision"] == a["result"]["issue_revision"],
                    "Confirmed Issue revision did not match the subsequent read.")
        else:
            read = fixture.cli("read-created", ["artifact", "show", a["result"]["artifact_id"],
                                                "--scope", f"area:{intent['area_id']}"])
            require(a["result"]["artifact_revision"] in json.dumps(read["data"]),
                    "Confirmed Artifact revision did not match the subsequent read.")

    def run_action(self, action, variant):
        if action in {"wrong_target", "denied"}:
            return self.refuse(action)
        if action in {"issue_replay", "artifact_replay"}:
            return self.replay(action.split("_")[0])
        return {"saved": self.saved, "partial": self.partial, "restart": self.restart}[action](variant)


ACTIONS = {"saved", "partial", "restart", "denied", "wrong_target", "issue_replay", "artifact_replay"}
ASSERTIONS = {
    "saved": ["saved issue and artifact identity", "other target issue refused"],
    "partial": ["Issue and Artifact selections unchanged by partial override"],
    "restart": ["verified stop", "stale endpoint rejected", "identity and snapshot preserved"],
    "denied": ["approval refusal", "Drone Issue write refused", "both targets unchanged"],
    "wrong_target": ["target refusal", "both targets unchanged"],
    "issue_replay": ["new receipt", "same result and commit on replay", "read confirmed revision"],
    "artifact_replay": ["new receipt", "same result and commit on replay", "read confirmed revision"],
}


def catalog():
    raw = CATALOG.read_bytes()
    value = tomllib.loads(raw.decode())
    for name, definition in value["cases"].items():
        identifier(name)
        if (set(definition) - {"version", "action", "targets", "variants", "requires_approval", "timeout_seconds"}
                or definition["action"] not in ACTIONS or not definition["targets"]
                or not set(definition["targets"]) <= {"a", "b"}
                or not 1 <= definition.get("timeout_seconds", 90) <= 300):
            raise QAError(f"Invalid action or target in {name}.")
    return value, hash_bytes(raw)


def selection(data, suite, requested):
    names = requested or data["suites"].get(suite)
    if not names:
        raise QAError("Unknown or empty suite.")
    selected = []
    for name in names:
        key, separator, variant = name.partition(":")
        variant = variant if separator else "default"
        definition = data["cases"].get(key)
        if definition is None or variant not in definition.get("variants", ["default"]):
            raise QAError(f"Unknown case or variant: {name}")
        if any(item["case"] == key and item["variant"] == variant for item in selected):
            raise QAError(f"Case was selected more than once: {name}")
        selected.append({**definition, "case": key, "variant": variant,
                         "definition_sha256": hash_bytes(encode(definition)),
                         "assertions": ASSERTIONS[definition["action"]],
                         "timeout_seconds": definition.get("timeout_seconds", 90)})
    return selected


def inputs():
    return {"fixture": "synthetic_scope_v1", "base_seed_sha256": digest(manual.SEED),
            "extra_seed_sha256": digest(EXTRA), "adapter_sha256": digest(LIFECYCLE),
            "case_adapter_sha256": digest(Path(__file__)),
            "fixture_adapter_sha256": digest(Path(__file__).with_name("fixture.py"))}
