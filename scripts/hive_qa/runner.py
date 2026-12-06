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
from .cleanup import finish_cleanup, intent_path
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


def case_dir(folder, plan):
    return folder / "cases" / identifier(plan["case"]) / identifier(plan["variant"])


def attempt_number(path):
    suffix = path.name.removeprefix("attempt-")
    return int(suffix) if suffix.isascii() and suffix.isdecimal() else 0


def attempts(folder, plan):
    return sorted((path for path in case_dir(folder, plan).glob("attempt-*") if attempt_number(path)),
                  key=attempt_number)


def new_attempt(folder, plan):
    parent = case_dir(folder, plan)
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    number = max((attempt_number(path) for path in attempts(folder, plan)), default=0) + 1
    path = parent / f"attempt-{number:04d}"
    path.mkdir(mode=0o700)
    return path, number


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
    previous_report = None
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
        previous_report = read_run(store, source)
        previous_cases = {f"{item['case']}:{item['variant']}" for item in previous["cases"]}
        if args.failed:
            requested = [f"{item['case']}:{item['variant']}" for item in previous_report["cases"]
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
    selected = {(plan["case"], plan["variant"]) for plan in cases}
    origin = None if previous_report is None else {
        "run": source, "cases": [{key: item[key] for key in ("case", "variant", "verdict", "attempts", "reason")}
                                 for item in previous_report["cases"] if (item["case"], item["variant"]) in selected],
    }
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
            "inputs": inputs(), "tools": tools, "from": source, "origin": origin, "owner": manifest_owner(),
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
    identity = {key: plan[key] for key in ("case", "variant", "definition_sha256")}
    if plan.get("requires_approval") and not manifest["synthetic_writes"]:
        path = case_dir(folder, plan)
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        return path, {"verdict": "blocked", "reason": "Requires explicit --synthetic-writes for the synthetic approval."}
    path, number = new_attempt(folder, plan)
    store.put(path / "attempt.json", {**identity, "number": number, "started": now()}, run)
    recorder = Recorder(store, run, path, timeout=plan["timeout_seconds"])
    try:
        Cases(fixtures, recorder, store, run, path).run_action(plan["action"], plan["variant"])
        return path, {"verdict": "passed", "reason": "All action assertions and mandatory raw steps completed.",
                      "assertions": [{"name": check, "status": "passed"} for check in plan["assertions"]]}
    except ProductFailure as error:
        return path, {"verdict": "failed", "reason": str(error)}
    except (QAError, manual.QAError, OSError, ValueError, KeyError) as error:
        return path, {"verdict": "error", "reason": str(error)[:1800]}


def cleanup_fixtures(base, store, run, folder, fixtures, manifest, reservation):
    recorder = Recorder(store, run, private(folder / "cleanup", create=True), essential=True)
    for target in manifest["slots"]:
        finish_cleanup(base, store, folder, reservation, target, target not in manifest["persistent"],
                       fixtures.get(target), recorder)


def end_run(store, run, folder, **outcome):
    result = folder / "result.json"
    if not result.exists():
        store.put(result, {**outcome, "finished": now()}, run, essential=True)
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
                    path, outcome = execute_case(store, key, folder, manifest, plan, fixtures)
                    store.put(path / "result.json", {**outcome, "finished": now()}, key, essential=True)
                    outcomes.append(outcome["verdict"])
                    if outcome["verdict"] == "error":
                        raise QAError("An attempt has an evidence or runtime error; preserve its targets for reconciliation.")
                cleanup_fixtures(base, store, key, folder, fixtures, manifest, reservation)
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
            cleanup_fixtures(base, store, key, folder, {"a": fixture}, manifest, reservation)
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
            root = base / "hive-qa-sandboxes" / slug
            if intent_path(folder, target).is_file() and not root.exists() and not root.is_symlink():
                continue
            fixture = Fixture(base, slug, recorder, reservation, existing=True)
            fixture.reconcile_binding(original)
            fixture.verify(manifest["tools"])
            fixtures[target] = fixture
        if not (folder / "interrupted.json").exists():
            store.put(folder / "interrupted.json", {"state": "interrupted", "finished": now(),
                                                   "reason": "Original runner released its lock without a result."},
                      key, essential=True)
        results = []
        for path in (path for plan in manifest["cases"] for path in attempts(folder, plan)):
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
        prior = [item for file in directory.glob("*/result.json") for item in read_json(file)["writes"]
                 if item["state"] in {"committed", "not_committed"}]
        for written in folder.glob("cases/*/*/attempt-*/write-intent.json"):
            attempt_path = written.parent
            recorded = read_json(attempt_path / "result.json")
            if recorded["verdict"] in {"passed", "failed"}:
                continue
            intent = read_json(written)
            confirmed = next((item for item in prior if item["intent"] == intent), None)
            if confirmed is not None:
                results.append(confirmed)
                continue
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
        cleanup_fixtures(base, store, key, folder, fixtures, manifest, reservation)
        end_run(store, key, folder, state="interrupted", reconciled=True)
        print(json.dumps(results, indent=2))
        return 0


def read_steps(folder, path, deletions, pending):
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
    return steps


def reproduction_links(store):
    children = {}
    for manifest in store.runs.glob("*/manifest.json"):
        value = read_json(manifest)
        if value.get("from"):
            children.setdefault(value["from"], []).append((value["started"], value["run"]))
    return {key: [run for _, run in sorted(values)] for key, values in children.items()}


def read_run(store, key, links=None, include_origin=True):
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
        history = []
        decision = case_dir(folder, plan) / "result.json"
        verdict = read_json(decision) if decision.exists() else None
        for path in attempts(folder, plan):
            outcome_path = path / "result.json"
            outcome = read_json(outcome_path) if outcome_path.exists() else None
            if not (path / "attempt.json").exists():
                # Accept old blocked cases that recorded a result but never started.
                verdict = outcome or verdict
                continue
            started = read_json(path / "attempt.json")
            if started["number"] != attempt_number(path):
                raise QAError(f"Attempt sequence does not match its directory: {path.name}")
            if outcome is None and result["state"] == "interrupted":
                outcome = {"verdict": "error", "reason": "Interrupted before verdict."}
            history.append({"number": started["number"], "started": started["started"],
                            **(outcome or {"verdict": "running", "reason": "Awaiting an attempt verdict."}),
                            "steps": read_steps(folder, path, deletions, pending)})
            if outcome is not None:
                verdict = outcome
        if verdict is None:
            verdict = {"verdict": "not-run", "reason": "No attempt verdict was recorded."}
        rows.append({"case": plan["case"], "variant": plan["variant"], **verdict,
                     "attempts": len(history), "attempt_history": history,
                     "steps": history[-1]["steps"] if history else []})
    links = reproduction_links(store) if links is None else links
    origin = manifest.get("origin")
    source = manifest.get("from")
    if include_origin and origin is None and source:
        previous = store.runs / identifier(source) / "manifest.json"
        selected = {(row["case"], row["variant"]) for row in rows}
        previous_rows = read_run(store, source, links, include_origin=False)["cases"] if previous.is_file() else []
        origin = {"run": source, "cases": [{field: row[field] for field in ("case", "variant", "verdict", "attempts", "reason")}
                                          for row in previous_rows if (row["case"], row["variant"]) in selected]}
    return {"manifest": manifest, **result, "cases": rows, "path": str(folder),
            "origin": origin, "follow_ups": links.get(key, []),
            "bindings": read_json(folder / "bindings.json") if (folder / "bindings.json").exists() else {},
            "released": (folder / "released.json").exists(),
            "reconciliation": [str(file.relative_to(folder))
                               for file in sorted(folder.glob("reconciliation/*/result.json"))]}
