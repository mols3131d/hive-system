#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { QAError, runCli } from "./src/platform/runtime.ts";

const help = `Usage: node tools/hive-qa/hive-qa.ts [--workspaces-root PATH] [--config PATH.yml] <command>

  list [--suite NAME]
  run [--suite NAME | --case NAME[:VARIANT] | --failed]
      [--from RUN] [--slot a|b=SLUG] [--synthetic-writes]
  status RUN
  report [RUN | --history | --compare LEFT RIGHT] [--case NAME] [--suite NAME]
         [--hive-sha SHA] [--hive-sha256 DIGEST] [--fixture NAME] [--since ISO] [--json]
  reconcile RUN
  clean SANDBOX
  triage RUN --case NAME --reason TEXT --owner NAME [--follow-up URL]
  evidence prune (--preview | --apply --evidence ID)
  evidence share RUN --evidence ID
  evidence reconcile

Requires an FFI-enabled Node.js build (26.1.0 or newer).
Run with node --experimental-ffi on 64-bit Ubuntu WSL2.
The default QA configuration is ~/.config/hive-qa/config.yml.`;
const commands = [
  "list",
  "run",
  "status",
  "report",
  "reconcile",
  "clean",
  "triage",
  "evidence",
];
const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const repeat = { type: "string", multiple: true } as const;

function requireArg(value: string | undefined, name: string): string {
  if (value === undefined || value === "")
    throw new QAError(`Missing required ${name}.`);
  return value;
}

const display = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function main(args: string[]): Promise<number> {
  const { catalog } = await import("./src/cases/cases.ts");
  const { config, toolPaths } = await import("./src/config/config.ts");
  const { reports } = await import("./src/reporting/report.ts");
  const { share } = await import("./src/results/record.ts");
  const { cleanSlot, reconcile, runPlan, triage } = await import(
    "./src/execution/run.ts"
  );
  const { readHistory, readRun } = await import("./src/results/read-run.ts");
  const { platform } = await import("./src/sandbox/sandbox.ts");
  const { Store } = await import("./src/results/store.ts");
  const { identifier, info, names } = await import("./src/platform/files.ts");
  const index = args.findIndex(
    (value, i) =>
      commands.includes(value) &&
      !["--workspaces-root", "--config"].includes(args[i - 1]),
  );
  if (index < 0) throw new QAError("Select a QA command. See --help.");
  const cmd = args[index];
  const { values: globals } = parseArgs({
    args: args.slice(0, index),
    options: { "workspaces-root": string, config: string },
  });
  const rest = args.slice(index + 1);
  process.umask(0o077);
  if (cmd === "list") {
    const { values } = parseArgs({ args: rest, options: { suite: string } });
    const [catalogData, fingerprint] = catalog();
    if (values.suite) {
      if (!Object.hasOwn(catalogData.suites, values.suite))
        throw new QAError("Unknown suite.");
      const selected = catalogData.suites[values.suite];
      catalogData.suites = { [values.suite]: selected };
      const keys = new Set(selected.map((name) => name.split(":")[0]));
      catalogData.cases = Object.fromEntries(
        Object.entries(catalogData.cases).filter(([name]) => keys.has(name)),
      );
    }
    display({ catalog_sha256: fingerprint, ...catalogData });
    return 0;
  }
  const base = globals["workspaces-root"] ?? join(homedir(), "workspaces");
  platform(base);
  const path = globals.config ?? join(homedir(), ".config/hive-qa/config.yml");
  const explicit = globals.config !== undefined;
  const readConfig = () => config(path, explicit);
  const readPolicy = () => readConfig()[0];
  if (cmd === "run") {
    const { values } = parseArgs({
      args: rest,
      options: {
        suite: string,
        case: repeat,
        failed: boolean,
        from: string,
        slot: repeat,
        "synthetic-writes": boolean,
      },
    });
    if (
      [values.suite, values.case, values.failed].filter(Boolean).length > 1 ||
      (values.failed && !values.from) ||
      (values.from && values.suite)
    ) {
      throw new QAError(
        "Use --failed with --from, or select named cases in the previous run.",
      );
    }
    const [requestedPolicy, tools, defaults] = readConfig();
    const store = new Store(base, path, readPolicy, requestedPolicy);
    store.policy();
    return runPlan(
      {
        suite: values.suite,
        cases: values.case,
        failed: !!values.failed,
        previous: values.from,
        slots: values.slot ?? [],
        syntheticWrites: !!values["synthetic-writes"],
      },
      base,
      store,
      toolPaths(tools, path),
      defaults,
    );
  }
  const store = new Store(base, path, readPolicy);
  store.policy();
  switch (cmd) {
    case "status":
    case "reconcile":
    case "clean": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      if (positionals.length !== 1)
        throw new QAError(`Supply one identifier for ${cmd}.`);
      const id = positionals[0];
      if (cmd === "reconcile") return reconcile(base, store, id);
      if (cmd === "clean")
        display(
          await cleanSlot(base, store, id, toolPaths(readConfig()[1], path)),
        );
      else
        display(
          store.locked(() => ({
            ...readRun(store, id),
            capacity: store.capacity(),
          })),
        );
      break;
    }
    case "report": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          history: boolean,
          compare: string,
          case: string,
          suite: string,
          "hive-sha": string,
          "hive-sha256": string,
          fixture: string,
          since: string,
          json: boolean,
        },
      });
      if (
        positionals.length > 1 ||
        (values.compare && positionals.length !== 1)
      ) {
        throw new QAError(
          "Supply one run or the two exact run identifiers for --compare.",
        );
      }
      const options = {
        detail: values.case,
        suite: values.suite,
        hiveSha: values["hive-sha"],
        hiveHash: values["hive-sha256"],
        fixture: values.fixture,
        since: values.since ? Date.parse(values.since) / 1000 : undefined,
        json: values.json,
      };
      const lines = store.locked(() => {
        if (values.compare)
          return reports(options, {
            kind: "compare",
            left: readRun(store, values.compare),
            right: readRun(store, positionals[0]),
          });
        const capacity = () => (values.json ? store.capacity() : undefined);
        if (positionals[0])
          return reports(options, {
            kind: "run",
            report: readRun(store, positionals[0]),
            capacity: capacity(),
          });
        if (options.since !== undefined && !Number.isFinite(options.since))
          throw new QAError("Invalid ISO-8601 start time.");
        return reports(options, {
          kind: "history",
          reports: readHistory(store),
          capacity: capacity(),
        });
      });
      for (const line of lines) console.log(line);
      break;
    }
    case "triage": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          case: string,
          reason: string,
          owner: string,
          "follow-up": string,
        },
      });
      if (positionals.length !== 1)
        throw new QAError("Triage requires one run.");
      const name = requireArg(values.case, "--case");
      const reason = requireArg(values.reason, "--reason");
      const owner = requireArg(values.owner, "--owner");
      console.log(
        triage(store, positionals[0], name, reason, owner, values["follow-up"]),
      );
      break;
    }
    case "evidence": {
      const [action, ...args] = rest;
      if (action === "reconcile" && !args.length)
        display(store.reconcileDeletion());
      else if (action === "share") {
        const { values, positionals } = parseArgs({
          args,
          allowPositionals: true,
          options: { evidence: string },
        });
        if (positionals.length !== 1)
          throw new QAError("Share requires one run.");
        display(
          share(
            store,
            positionals[0],
            requireArg(values.evidence, "--evidence"),
          ),
        );
      } else if (action === "prune") {
        const { values } = parseArgs({
          args,
          options: { preview: boolean, apply: boolean, evidence: repeat },
        });
        if (
          values.preview === values.apply ||
          (values.apply && !values.evidence?.length)
        ) {
          throw new QAError(
            "Select --preview or --apply with exact evidence IDs.",
          );
        }
        if (values.preview)
          store.locked(() =>
            display({
              capacity: store.capacity(),
              candidates: Array.from(
                store.pruneCandidates(
                  names(store.runs).filter((run) =>
                    info(join(store.runs, run, "manifest.json")),
                  ),
                ),
              ),
            }),
          );
        else
          for (const id of values.evidence ?? [])
            display(store.prune(identifier(id)));
      } else throw new QAError("Select evidence prune, share or reconcile.");
      break;
    }
  }
  return 0;
}

await runCli(help, main);
