"""Plan, reserve, execute and reconcile independent WSL Hive QA runs."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

from .cases import Cases, catalog, inputs, selection
from .fixture import ACTOR, Fixture, ProductFailure, Reservations, manual, owner_identity, process_ticks, verify_tools
from .record import Recorder
from .store import QAError, canonical, digest, encode, identifier, now, private, publish, read_json


def wsl_base(path):
    canonical(path)
    if "wsl2" not in os.uname().release.lower():
        raise QAError("This runner requires Ubuntu WSL2.")
    fs = subprocess.check_output(["/usr/bin/findmnt", "-n", "-o", "FSTYPE", "-T", str(path)], text=True)
    if fs.strip() != "ext4":
        raise QAError("Use an existing workspaces base on the WSL Linux ext4 filesystem.")
    return path


def run_dir(store, run):
    folder = private(store.runs / identifier(run))
    return folder, read_json(folder / "manifest.json")


def attempt_dir(folder, plan, create=False):
    parent = folder / "cases" / plan["case"] / plan["variant"]
    if create:
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    return private(parent / "attempt-0001", create=create)


def alive(owner):
    current = owner_identity()
    if owner["boot"] != current["boot"]:
        return False
    if owner.get("namespace") != os.readlink("/proc/self/ns/pid"):
        return None
    try:
        return process_ticks(owner["pid"]) == owner["ticks"]
    except FileNotFoundError:
        return False


def manifest_owner():
    return {**owner_identity(), "namespace": os.readlink("/proc/self/ns/pid")}


def create_plan(args, store, tools, defaults):
    data, catalog_sha = catalog()
    suite = None if args.case else args.suite or defaults.get("suite", "regression")
    source = None
    seed = "qa-scope-1"
    requested = args.case
    if args.previous:
        _, previous = run_dir(store, args.previous)
        if args.slot:
            raise QAError("A reproduction must use new fixture slots.")
        source = args.previous
        if previous["catalog_sha256"] != catalog_sha or previous["inputs"] != inputs():
            raise QAError("The frozen reproduction inputs or adapter are unavailable.")
        if previous["tools"] != tools:
            raise QAError("The frozen reproduction installation or source is unavailable.")
        previous_cases = {f"{item['case']}:{item['variant']}" for item in previous["cases"]}
        if args.failed:
            snapshot = read_run(store, source)
            requested = [f"{item['case']}:{item['variant']}" for item in snapshot["cases"]
                         if item["verdict"] == "failed"]
            if not requested:
                raise QAError("Previous run has no product failures to reproduce.")
        if not requested:
            raise QAError("Select --failed or a case from the previous plan.")
        requested = [name if ":" in name else name + ":default" for name in requested]
        if not set(requested) <= previous_cases:
            raise QAError("A reproduction case must belong to the previous plan.")
        seed = previous["seed"]
        suite = None
    cases = selection(data, suite, requested)
    key = "qa-" + uuid.uuid4().hex[:20]
    needed = {target for plan in cases for target in plan["targets"]}
    slots = {target: f"{key}-{target}" for target in sorted(needed)}
    persistent = []
    for value in args.slot:
        target, equals, slug = value.partition("=")
        if not equals or target not in needed or target in persistent:
            raise QAError("Each --slot must provide a unique planned a/b=SLUG binding.")
        slots[target] = manual.slug(slug)
        persistent.append(target)
    if len(set(slots.values())) != len(slots):
        raise QAError("Plan targets cannot share a sandbox slot.")
    return {"schema": 1, "run": key, "suite": suite, "cases": cases, "slots": slots,
            "persistent": persistent, "catalog_sha256": catalog_sha, "seed": seed,
            "inputs": inputs(), "tools": tools, "from": source, "owner": manifest_owner(),
            "synthetic_writes": args.synthetic_writes, "started": now(),
            "kernel": os.uname().release, "runner_version": 1}


def setup_fixtures(base, store, run, folder, manifest, reservation):
    recorder = Recorder(store, run, private(folder / "environment", create=True), timeout=120)
    fixtures = {}
    for target, slug in manifest["slots"].items():
        fixtures[target] = Fixture(base, slug, recorder, reservation)
    inodes = [tuple(manual.identity(fixture.root)) for fixture in fixtures.values()]
    if len(set(inodes)) != len(inodes):
        raise QAError("Two named targets resolved to the same directory identity.")
    for fixture in fixtures.values():
        if fixture.qa.meta["phase"] != "empty":
            fixture.verify(manifest["tools"])
            fixture.qa.assert_stopped()
    for fixture in fixtures.values():
        fixture.prepare(manifest["tools"])
    identities = [fixture.qa.meta["workspace_id"] for fixture in fixtures.values()]
    if len(set(identities)) != len(identities):
        raise QAError("Two named targets resolved to the same workspace or storage identity.")
    binding = {target: {**read_json(reservation.paths[fixture.slug]), "tools": fixture.qa.meta["tool_versions"]}
               for target, fixture in fixtures.items()}
    store.put(folder / "bindings.json", binding, run)
    return fixtures


def execute_case(store, run, folder, manifest, plan, fixtures):
    path = attempt_dir(folder, plan, create=True)
    identity = {key: plan[key] for key in ("case", "variant", "definition_sha256")}
    if plan.get("requires_approval") and not manifest["synthetic_writes"]:
        return {"verdict": "blocked", "reason": "Requires explicit --synthetic-writes for the synthetic approval."}
    store.put(path / "attempt.json", {**identity, "number": 1, "started": now()}, run)
    recorder = Recorder(store, run, path, timeout=plan["timeout_seconds"])
    try:
        Cases(fixtures, recorder, store, run, path).run_action(plan["action"], plan["variant"])
        return {"verdict": "passed", "reason": "All action assertions and mandatory raw steps completed.",
                "assertions": [{"name": check, "status": "passed"} for check in plan["assertions"]]}
    except ProductFailure as error:
        return {"verdict": "failed", "reason": str(error)}
    except (QAError, manual.QAError, OSError, ValueError, KeyError) as error:
        return {"verdict": "error", "reason": str(error)[:1800]}


def cleanup_fixtures(store, run, folder, fixtures, manifest):
    recorder = Recorder(store, run, private(folder / "cleanup", create=True), essential=True)
    for target, fixture in fixtures.items():
        stop = fixture.lifecycle(recorder, temporary=target not in manifest["persistent"])
        store.put(folder / "cleanup" / f"{target}.json", stop, run, essential=True)


def end_run(store, run, folder, **outcome):
    store.put(folder / "result.json", {**outcome, "finished": now()}, run, essential=True)
    # One durable record releases the entire set, including after a crash.
    store.put(folder / "released.json", {"timestamp": now()}, run, essential=True)


def run(args, base, store, tools, defaults):
    manifest = create_plan(args, store, tools, defaults)
    key = manifest["run"]
    folder = store.start_run(key, lambda policy: {**manifest, "policy": policy})
    print(f"Run {key}", flush=True)
    reservation = Reservations(store, base, manifest["slots"], key)
    try:
        with reservation.acquire():
            verify_tools(tools, store.config_path)
            for slug in manifest["slots"].values():
                candidate = base / "hive-qa-sandboxes" / slug
                if candidate.exists() and not (candidate / ".managed-qa.json").is_file():
                    raise QAError(f"Refusing to adopt the existing sandbox {slug}.")
            reservation.claim()
            try:
                fixtures = setup_fixtures(base, store, key, folder, manifest, reservation)
                outcomes = []
                for plan in manifest["cases"]:
                    outcome = execute_case(store, key, folder, manifest, plan, fixtures)
                    path = attempt_dir(folder, plan)
                    store.put(path / "result.json", {**outcome, "finished": now()}, key, essential=True)
                    outcomes.append(outcome["verdict"])
                    if outcome["verdict"] == "error":
                        raise QAError("An attempt has an evidence or runtime error; preserve its targets for reconciliation.")
                cleanup_fixtures(store, key, folder, fixtures, manifest)
                end_run(store, key, folder, state="completed")
                return 0 if all(value in {"passed", "skipped"} for value in outcomes) else 1
            except (QAError, manual.QAError, OSError, ValueError, KeyError, KeyboardInterrupt) as error:
                # Never release a reservation whose original runtime or writes are unresolved.
                store.put(folder / "interrupted.json", {"state": "interrupted", "reason": str(error)[:1800],
                                                       "finished": now()}, key, essential=True)
                print(f"{key} interrupted: {error}", file=sys.stderr)
                return 1
    except (QAError, OSError) as error:
        # A partial claim after a recording error must remain recoverable.
        partial = any(path.exists() and read_json(path)["run"] == key
                      for path in reservation.paths.values())
        if partial:
            raise
        end_run(store, key, folder, state="blocked", reason=str(error))
        print(f"{key} blocked: {error}", file=sys.stderr)
        return 1


def observe_receipt(fixture, intent):
    qa = fixture.qa
    pending = qa.workspace_state() / "pending-request.json"
    recovery = None
    if pending.exists():
        marker = read_json(pending)
        if (marker.get("request_id") != intent["request_id"] or marker.get("fingerprint") != intent["fingerprint"]
                or marker.get("kind") != f"{intent['kind']}.create"
                or marker.get("workspace_id") != intent["workspace_id"]
                or marker.get("area_id") != intent["area_id"]):
            return {"state": "unresolved", "reason": "Pending record does not match the original exact request."}
        with fixture.command_lock():
            if qa.meta["phase"] != "stopped":
                qa.stop()
            recovery = qa.lifecycle("recover", "--dolt-bin", qa.dolt)
            if recovery["outcome"] == "rolled_back":
                return {"state": "not_committed", "recovery": recovery}
    if intent["kind"] != "issue" or intent["purpose"] != "replay" or not intent.get("selector"):
        return {"state": "unresolved", "recovery": recovery,
                "reason": "No supported exact online receipt lookup for this write kind."}
    if qa.meta["phase"] == "stopped":
        with fixture.command_lock():
            fixture.start()
    live = qa.status()
    if live["hive"]["pending_request"] != "unrecorded":
        return {"state": "unresolved", "reason": "A pending request needs verified-stop recovery."}
    issue = fixture.cli("find-original-issue", ["issue", "show", intent["selector"]])["data"]["issue"]
    commit = live["hive"]["committed_identity"]["dolt_commit"]
    invocation = str(uuid.uuid4())
    stamp = datetime.now(timezone.utc)
    proof = {"version": 1, "workspace_id": intent["workspace_id"], "bot_id": None,
             "evidence_id": invocation, "revision": "qa-v1", "source_ref": "hive-qa-fixture", "issuer_ref": ACTOR,
             "actor_ref": ACTOR, "area_id": intent["area_id"], "issue_id": issue["id"],
             "operations": ["inspect_operation_receipt"],
             "record": {"kind": "operation_receipt", "id": intent["request_id"], "revision": commit},
             "invocation_id": invocation, "db_commit": commit,
             "valid_from": (stamp - timedelta(minutes=1)).isoformat(),
             "expires_at": (stamp + timedelta(hours=1)).isoformat(), "withdrawn": False}
    inputs_dir = private(fixture.root / "tmp/qa-inputs", create=True)
    evidence = inputs_dir / ("inspect-" + invocation + ".json")
    publish(evidence, encode(proof))
    response = fixture.cli("inspect-original-receipt", [
        "operation", "show", intent["request_id"], "--area", intent["area_id"],
        "--issue", issue["id"], "--actor", ACTOR, "--invocation-id", invocation,
        "--evidence-file", evidence,
    ], explicit=True)["data"]
    if response["outcome"] == "confirmed" and response["result"]["issue_id"] == issue["id"]:
        return {"state": "committed", "receipt": response}
    return {"state": "unresolved", "receipt": response}


def clean_slot(base, store, slug, tools):
    slug = manual.slug(slug)
    key = "qa-" + uuid.uuid4().hex[:20]
    slots = {"a": slug}
    manifest = {"schema": 1, "run": key, "suite": "environment-clean", "cases": [], "slots": slots,
                "persistent": [], "inputs": inputs(), "tools": tools, "started": now(), "owner": manifest_owner()}
    folder = store.start_run(key, lambda policy: {**manifest, "policy": policy})
    reservation = Reservations(store, base, slots, key)
    claimed = False
    try:
        with reservation.acquire():
            recorder = Recorder(store, key, private(folder / "cleanup", create=True), essential=True)
            fixture = Fixture(base, slug, recorder, reservation, existing=True)
            fixture.verify(tools)
            if fixture.qa.meta["phase"] != "stopped":
                raise QAError("Explicit clean requires an already stopped managed sandbox.")
            reservation.claim()
            claimed = True
            fixture.bind()
            cleanup_fixtures(store, key, folder, {"a": fixture}, manifest)
            end_run(store, key, folder, state="completed")
    except (QAError, manual.QAError, OSError, KeyError, ValueError) as error:
        if not claimed:
            end_run(store, key, folder, state="blocked", reason=str(error))
        else:
            store.put(folder / "interrupted.json", {"state": "interrupted", "reason": str(error)[:1800],
                                                   "finished": now()}, key, essential=True)
        raise
    return {"run": key, "cleaned": slug}


def reconcile(base, store, key):
    folder, manifest = run_dir(store, key)
    if (folder / "released.json").exists():
        raise QAError("The original reservations have already been released.")
    reservation = Reservations(store, base, manifest["slots"], key)
    with reservation.acquire():
        reservation.claim(recover=True)
        directory = private(folder / "reconciliation", create=True)
        attempt = private(directory / uuid.uuid4().hex, create=True)
        recorder = Recorder(store, key, attempt, essential=True)
        fixtures = {}
        for target, slug in manifest["slots"].items():
            original = read_json(reservation.paths[slug])
            fixture = Fixture(base, slug, recorder, reservation, existing=True)
            fixture.reconcile_binding(original)
            fixture.verify(manifest["tools"])
            fixtures[target] = fixture
        if not (folder / "interrupted.json").exists():
            store.put(folder / "interrupted.json", {"state": "interrupted", "finished": now(),
                                                   "reason": "Original runner released its lock without a result."},
                      key, essential=True)
        results = []
        for plan in manifest["cases"]:
            path = folder / "cases" / plan["case"] / plan["variant"] / "attempt-0001"
            if not (path / "attempt.json").exists():
                continue
            for step in (path / "steps").glob("*"):
                metadata = step / "evidence.json"
                if metadata.exists():
                    continue
                intervals = manifest["policy"]["private_raw_seconds"]
                published = now()
                raw = [{"id": uuid.uuid4().hex, "path": str(file.relative_to(folder)),
                        "grade": "private_raw", "producer": "subprocess", "length": file.stat().st_size,
                        "sha256": digest(file), "complete": False, "missing_reason": "completion not observed",
                        "published": published, "expires": published + intervals}
                       for name in ("stdout", "stderr") if (file := step / name).is_file()]
                if raw:
                    store.put(metadata, raw, key, essential=True)
            if not (path / "result.json").exists():
                store.put(path / "result.json", {"verdict": "error", "finished": now(),
                                                "reason": "Interrupted attempt; original exit observation retained."},
                          key, essential=True)
        for intent_path in folder.glob("cases/*/*/attempt-*/write-intent.json"):
            attempt_path = intent_path.parent
            recorded = read_json(attempt_path / "result.json")
            if recorded["verdict"] in {"passed", "failed"}:
                continue
            intent = read_json(intent_path)
            try:
                original = next(fixture for fixture in fixtures.values() if fixture.generation == intent["generation"]
                                and fixture.qa.meta["workspace_id"] == intent["workspace_id"])
                answer = observe_receipt(original, intent)
            except (ProductFailure, QAError, manual.QAError, OSError, ValueError, KeyError, StopIteration) as error:
                answer = {"state": "unresolved", "reason": str(error)[:1800]}
            results.append({"intent": intent, **answer})
        store.put(attempt / "result.json", {"observed": now(), "writes": results}, key, essential=True)
        if any(item["state"] == "unresolved" for item in results):
            print(json.dumps(results, indent=2))
            return 1
        cleanup_fixtures(store, key, folder, fixtures, manifest)
        end_run(store, key, folder, state="interrupted", reconciled=True)
        print(json.dumps(results, indent=2))
        return 0


def read_run(store, key):
    folder, manifest = run_dir(store, key)
    result = None
    for name in ("result.json", "interrupted.json"):
        if (folder / name).exists():
            result = read_json(folder / name)
            break
    if result is None:
        live = alive(manifest["owner"])
        result = {"state": {True: "running", False: "interrupted", None: "owner-unverified"}[live]}
    rows = []
    deletions = {item["evidence"]: item for item in store.deletion_records(key)}
    intent_path = store.retention / "intent.json"
    pending = read_json(intent_path) if intent_path.exists() else {}
    for plan in manifest["cases"]:
        path = folder / "cases" / plan["case"] / plan["variant"] / "attempt-0001"
        observed = (path / "attempt.json").exists()
        verdict = read_json(path / "result.json") if (path / "result.json").exists() else {}
        if not verdict:
            verdict = {"verdict": "error" if observed and result["state"] == "interrupted" else "not-run",
                       "reason": "Interrupted before verdict." if observed else "No attempt was started."}
        steps = []
        for step in sorted((path / "steps").glob("*")):
            exit_path = step / "exit.json"
            exit_result = read_json(exit_path) if exit_path.exists() else {"process_exit": "unobserved"}
            metadata = step / "evidence.json"
            evidence = read_json(metadata) if metadata.exists() else []
            for item in evidence:
                file = folder / item["path"]
                if item["id"] == pending.get("evidence"):
                    item["state"] = "deletion-unconfirmed"
                elif item["id"] in deletions:
                    item["state"] = "expired"
                elif not file.is_file():
                    item["state"] = "missing"
                elif not item["complete"]:
                    item["state"] = "partial"
                else:
                    item["state"] = "present"
            untracked = [str((step / name).relative_to(folder)) for name in ("stdout", "stderr")
                         if not metadata.exists() and (step / name).is_file()]
            steps.append({"path": str(step.relative_to(folder)), "exit": exit_result,
                          "evidence": evidence, "partial_files": untracked})
        rows.append({"case": plan["case"], "variant": plan["variant"], **verdict,
                     "attempts": int(observed), "steps": steps})
    return {"manifest": manifest, **result, "cases": rows, "path": str(folder),
            "bindings": read_json(folder / "bindings.json") if (folder / "bindings.json").exists() else {},
            "released": (folder / "released.json").exists(),
            "reconciliation": [str(file.relative_to(folder))
                               for file in sorted(folder.glob("reconciliation/*/result.json"))]}
