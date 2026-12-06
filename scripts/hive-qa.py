#!/usr/bin/python3
"""Run and inspect independent Hive CLI QA in Ubuntu WSL2."""

import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
import textwrap
import uuid

sys.dont_write_bytecode = True

from hive_qa.cases import catalog
from hive_qa.fixture import manual
from hive_qa.runner import clean_slot, read_run, reconcile, reproduction_links, run, run_dir, wsl_base
from hive_qa.store import QAError, Store, config, digest, encode, identifier, now, private, publish, read_json, within


def parse():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspaces-root", type=Path, default=Path.home() / "workspaces")
    parser.add_argument("--config", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    ls = commands.add_parser("list")
    ls.add_argument("--suite")
    execute = commands.add_parser("run")
    selected = execute.add_mutually_exclusive_group()
    selected.add_argument("--suite")
    selected.add_argument("--case", action="append")
    selected.add_argument("--failed", action="store_true")
    execute.add_argument("--from", dest="previous")
    execute.add_argument("--slot", action="append", default=[])
    execute.add_argument("--synthetic-writes", action="store_true")
    status = commands.add_parser("status")
    status.add_argument("run")
    report = commands.add_parser("report")
    report.add_argument("run", nargs="?")
    report.add_argument("--history", action="store_true")
    report.add_argument("--compare", nargs=2)
    report.add_argument("--case")
    report.add_argument("--suite")
    report.add_argument("--hive-sha")
    report.add_argument("--hive-sha256")
    report.add_argument("--fixture")
    report.add_argument("--since", help="UTC ISO-8601 earliest start")
    report.add_argument("--json", action="store_true")
    recovery = commands.add_parser("reconcile")
    recovery.add_argument("run")
    clean = commands.add_parser("clean", help="clean a stopped, managed sandbox through its slot lock")
    clean.add_argument("sandbox")
    triage = commands.add_parser("triage")
    triage.add_argument("run")
    triage.add_argument("--case", required=True)
    triage.add_argument("--reason", required=True)
    triage.add_argument("--owner", required=True)
    triage.add_argument("--follow-up")
    evidence = commands.add_parser("evidence")
    operations = evidence.add_subparsers(dest="evidence_command", required=True)
    prune = operations.add_parser("prune")
    mode = prune.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--apply", action="store_true")
    prune.add_argument("--evidence", action="append", default=[])
    share = operations.add_parser("share")
    share.add_argument("run")
    share.add_argument("--evidence", required=True)
    operations.add_parser("reconcile")
    return parser.parse_args()


def display(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def timeline(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%d %H:%MZ")


def run_link(run):
    identifier(run)
    return f"[{run}](../{run}/manifest.json)"


def report_summary(value, detail=None):
    manifest, cases = value["manifest"], value["cases"]
    lines = [f"# {manifest['run']}", "",
             f"{manifest['suite'] or 'Selected cases'} · {value['state']} · {timeline(value.get('finished', manifest['started']))}",
             f"Hive {manifest['tools']['hive_source_sha'][:12]} · {manifest['inputs']['fixture']}",
             f"Plan {len(cases)} · Attempts {sum(row['attempts'] for row in cases)}", "",
             " · ".join(f"{kind} {count}" for kind, count in sorted(Counter(row["verdict"] for row in cases).items())), ""]
    if value.get("reason"):
        lines += textwrap.wrap(value["reason"], width=78) + [""]
    origin = value["origin"]
    prior = {}
    if origin:
        lines.extend((f"Original run {run_link(origin['run'])}", ""))
        prior = {(item["case"], item["variant"]): item for item in origin["cases"]}
    for child in value["follow_ups"]:
        lines.append(f"Follow-up {run_link(child)}")
    if value["follow_ups"]:
        lines.append("")
    for case in cases:
        name = f"{case['case']}:{case['variant']}"
        if detail and detail not in {case["case"], name}:
            continue
        lines.extend(textwrap.wrap(f"- {case['verdict']} · {name} · {case['reason']}", width=78,
                                   subsequent_indent="  "))
        lines.append(f"  Attempts {case['attempts']}.")
        previous = prior.get((case["case"], case["variant"]))
        if previous:
            lines.extend(textwrap.wrap(f"  Original verdict {previous['verdict']} · {previous['reason']}",
                                       width=78, subsequent_indent="  "))
        lines.append(f"  Inspect with report --case {name}.")
        history = case["attempt_history"]
        for attempt in history if detail else history[:-1]:
            lines.extend(textwrap.wrap(f"  Attempt {attempt['number']} · {attempt['verdict']} · {attempt['reason']}",
                                       width=78, subsequent_indent="  "))
            if not detail:
                continue
            for step in attempt["steps"]:
                process = step["exit"]["process_exit"]
                lines.append(f"  - {Path(step['path']).name} · exit {process}")
                for item in step["evidence"]:
                    name = Path(item["path"]).name
                    if item["state"] in {"present", "partial"}:
                        file = Path(value["path"]) / item["path"]
                        lines.append(f"    - {item['state']} · [{name}](<{file}>)")
                    else:
                        lines.append(f"    - {item['state']} · {name} · {item['id']}")
                for path in step["partial_files"]:
                    lines.append(f"    - partial · {path}")
    for file in value["reconciliation"]:
        lines += ["", f"Reconciliation record: {file}"]
    return "\n".join(lines)


def reports(args, store):
    if args.compare:
        left, right = (read_run(store, key) for key in args.compare)
        a, b = left["manifest"], right["manifest"]
        reasons = [key for key in ("inputs", "seed", "catalog_sha256", "synthetic_writes")
                   if a.get(key) != b.get(key)]
        common = {(row["case"], row["variant"]): row for row in left["cases"]}
        comparisons = [{"case": row["case"], "variant": row["variant"], "left": first["verdict"],
                        "right": row["verdict"], "left_attempts": first["attempts"], "right_attempts": row["attempts"]}
                       for row in right["cases"] if (first := common.get((row["case"], row["variant"])))]
        display({"comparable": not reasons and bool(comparisons), "differences": reasons,
                 "left_hive": a["tools"], "right_hive": b["tools"], "cases": comparisons})
        return
    if args.run:
        result = read_run(store, args.run)
        result["capacity"] = store.capacity()
        if args.json:
            display(result)
        else:
            print(report_summary(result, args.case))
        return
    rows = []
    links = reproduction_links(store)
    since = datetime.fromisoformat(args.since).timestamp() if args.since else None
    for directory in store.runs.iterdir():
        if not (directory / "manifest.json").exists():
            continue
        result = read_run(store, directory.name, links)
        plan = result["manifest"]
        if any((args.suite and args.suite != plan["suite"],
                args.hive_sha and args.hive_sha != plan["tools"]["hive_source_sha"],
                args.hive_sha256 and args.hive_sha256 != plan["tools"]["hive_sha256"],
                args.fixture and args.fixture != plan["inputs"]["fixture"],
                since and since > plan["started"],
                args.case and not any(args.case in {item["case"], f"{item['case']}:{item['variant']}"}
                                      for item in plan["cases"]))):
            continue
        rows.append({"run": directory.name, "suite": plan["suite"], "started": plan["started"],
                     "finished": result.get("finished"), "state": result["state"],
                     "attempts": sum(item["attempts"] for item in result["cases"]),
                     "prior_failures": sum(attempt["verdict"] == "failed" for item in result["cases"]
                                           for attempt in item["attempt_history"][:-1]),
                     "origin": result["origin"], "follow_ups": result["follow_ups"],
                     "counts": Counter(item["verdict"] for item in result["cases"])})
    rows.sort(key=lambda value: value["started"], reverse=True)
    if args.json:
        display({"history": rows, "capacity": store.capacity()})
    else:
        for row in rows:
            concerns = sum(value for key, value in row["counts"].items() if key not in {"passed", "skipped"})
            print(f"{row['run']}  {timeline(row['finished'] or row['started'])}  {row['state']}  attention {concerns}")
            print(f"  {row['suite'] or 'Selected cases'} · use report {row['run']}")
            print(f"  Attempts {row['attempts']} · Earlier failed attempts {row['prior_failures']}")
            if row["origin"]:
                source = row["origin"]
                print(f"  From {run_link(source['run'])}")
                failed = sum(case["verdict"] == "failed" for case in source["cases"])
                print(f"  Original failed cases {failed}")
            for child in row["follow_ups"]:
                print(f"  Follow-up {run_link(child)}")


def share(store, run_id, evidence_id):
    folder, manifest = run_dir(store, run_id)
    with store.lock():
        if store.protect_reason(run_id):
            raise QAError("Active or unresolved source evidence cannot be shared.")
        directory = private(folder / "shared", create=True)
        selected = directory / identifier(evidence_id)
        shared = selected / "summary.json"
        if shared.exists() and (selected / "evidence.json").is_file():
            return {"path": str(shared), "already_published": True}
        if selected.exists():
            raise QAError("An incomplete share is preserved for inspection.")
        candidates = store.prune_candidates([run_id])
        item = next((item for item in candidates if item["id"] == evidence_id and item["complete"]), None)
        if item is None or item["grade"] != "private_raw":
            raise QAError("Requested raw evidence is unavailable.")
        original = within(folder, item["path"])
        if digest(original) != item["sha256"]:
            raise QAError("Raw evidence digest changed.")
        try:
            payload = json.loads(original.read_bytes())
        except (ValueError, UnicodeError):
            payload = {}
        code = read_json(original.parent / "exit.json")
        result = {"command": payload.get("command") if isinstance(payload, dict) else None,
                  "error_code": (payload.get("error") or {}).get("code") if isinstance(payload, dict) else None,
                  "process_exit": code["process_exit"], "source_evidence": evidence_id,
                  "redactions": ["raw arguments, paths, body, credentials and diagnostic text omitted"]}
        data = encode(result)
        timestamp = now()
        meta = [dict(id=uuid.uuid4().hex, path=str(shared.relative_to(folder)), grade="shareable_copy",
                     producer="redacted summary", length=len(data), sha256=hashlib.sha256(data).hexdigest(),
                     complete=True, published=timestamp,
                     expires=timestamp + manifest["policy"]["shareable_copy_seconds"])]
        note = encode(meta)
        store.gate(len(data) + len(note))
        private(selected, create=True)
        publish(shared, data)
        publish(selected / "evidence.json", note)
        return {"path": str(shared), "already_published": False}


def main():
    args = parse()
    os.umask(0o077)
    try:
        if args.command == "list":
            value, fingerprint = catalog()
            if args.suite:
                names = value["suites"].get(args.suite)
                if names is None:
                    raise QAError("Unknown suite.")
                value["suites"] = {args.suite: names}
                keys = {name.split(":")[0] for name in names}
                value["cases"] = {key: spec for key, spec in value["cases"].items() if key in keys}
            display({"catalog_sha256": fingerprint, **value})
            return 0
        base = wsl_base(args.workspaces_root)
        config_path = args.config or Path.home() / ".config/hive-qa/config.toml"
        store = Store(base, config_path, args.config is not None, create=args.command == "run")
        store.policy()
        if args.command == "run":
            if args.failed and not args.previous or args.previous and args.suite:
                raise QAError("Use --failed with --from, or select named cases in the previous run.")
            _, tools, defaults = config(config_path, args.config is not None)
            for name in ("hive", "dolt"):
                if name in tools and not Path(tools[name]).is_absolute():
                    tools[name] = str(config_path.parent / tools[name])
            return run(args, base, store, tools, defaults)
        if args.command == "status":
            with store.lock():
                value = read_run(store, args.run)
                value["capacity"] = store.capacity()
            display(value)
        elif args.command == "report":
            with store.lock():
                reports(args, store)
        elif args.command == "reconcile":
            return reconcile(base, store, args.run)
        elif args.command == "clean":
            display(clean_slot(base, store, args.sandbox, config(config_path, args.config is not None)[1]))
        elif args.command == "triage":
            folder, manifest = run_dir(store, args.run)
            if not any(args.case in {plan["case"], f"{plan['case']}:{plan['variant']}"} for plan in manifest["cases"]):
                raise QAError("Triage case is not in the original plan.")
            directory = private(folder / "triage", create=True)
            path = directory / (uuid.uuid4().hex + ".json")
            store.put(path, {"case": args.case, "owner": args.owner[:240], "reason": args.reason[:1800],
                             "follow_up": args.follow_up, "timestamp": now()})
            print(path)
        elif args.evidence_command == "share":
            display(share(store, args.run, args.evidence))
        elif args.evidence_command == "reconcile":
            display(store.reconcile_deletion())
        elif args.preview:
            with store.lock():
                display({"capacity": store.capacity(), "candidates": list(store.prune_candidates(
                    folder.name for folder in store.runs.iterdir() if (folder / "manifest.json").exists()))})
        elif args.evidence:
            for selected in args.evidence:
                display(store.prune(identifier(selected)))
        else:
            raise QAError("Select the exact evidence IDs from --preview.")
        return 0
    except (OSError, QAError, manual.QAError, KeyError, ValueError) as error:
        print(f"Hive QA: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
