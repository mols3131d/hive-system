import fs from "node:fs";
import { basename, join, relative } from "node:path";
import type { Case, Target } from "./cases/cases.ts";
import {
  identifier,
  info,
  names,
  privateDir,
  readJson,
  within,
} from "./files.ts";
import { ownerIdentity, processTicks, type Slots } from "./fixture.ts";
import { errorCode } from "./linux.ts";
import { type Product, QAError } from "./runtime.ts";
import type { Deletion, Evidence, Policy, Store, Tools } from "./store.ts";

export interface CaseOutcome {
  verdict: string;
  reason: string;
  assertions?: { name: string; status: string }[];
  finished?: number;
}
type LabeledOutcome = CaseOutcome & {
  case: string;
  variant: string;
  attempts: number;
};
export interface Origin {
  run: string;
  cases: LabeledOutcome[];
}
export interface Manifest {
  schema: number;
  run: string;
  suite: string | null;
  cases: Case[];
  slots: Slots;
  persistent: Target[];
  catalog_sha256?: string;
  seed?: string;
  inputs: Record<string, string>;
  tools: Partial<Tools>;
  from?: string | null;
  origin?: Origin | null;
  owner: ReturnType<typeof owner>;
  started: number;
  synthetic_writes?: boolean;
  kernel?: string;
  runner_version?: number;
  policy: Policy;
}

export const owner = () => ({
  ...ownerIdentity(),
  namespace: fs.readlinkSync("/proc/self/ns/pid"),
});
export const caseDir = (folder: string, plan: Case) =>
  join(folder, "cases", identifier(plan.case), identifier(plan.variant));
const attemptNumber = (path: string) =>
  Number(/^attempt-(\d+)$/.exec(basename(path))?.[1] ?? 0);
export const attempts = (folder: string, plan: Case) =>
  names(caseDir(folder, plan))
    .map((name) => join(caseDir(folder, plan), name))
    .filter(attemptNumber)
    .sort((a, b) => attemptNumber(a) - attemptNumber(b));

type RunReader = Pick<Store, "runs" | "retention" | "deletionRecords">;

export function runDir(
  store: Pick<RunReader, "runs">,
  run: string,
): [string, Manifest] {
  const folder = privateDir(join(store.runs, identifier(run)));
  return [folder, readJson<Manifest>(join(folder, "manifest.json"))];
}

export { attemptNumber };

export function ownerAlive(observed: Manifest["owner"]): boolean | null {
  const current = owner();
  if (observed.boot !== current.boot) return false;
  if (observed.namespace !== current.namespace) return null;
  try {
    return processTicks(observed.pid) === observed.ticks;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return false;
  }
}

function readSteps(
  folder: string,
  path: string,
  deletions: Set<string>,
  pending?: Deletion,
) {
  return names(join(path, "steps")).map((name) => {
    const step = join(path, "steps", name);
    const exitFile = join(step, "exit.json");
    const exit = info(exitFile)
      ? readJson(exitFile)
      : { process_exit: "unobserved" };
    const meta = join(step, "evidence.json");
    const exists = info(meta);
    const evidence = (exists ? readJson<Evidence[]>(meta) : []).map((item) => ({
      ...item,
      state:
        item.id === pending?.evidence
          ? "deletion-unconfirmed"
          : deletions.has(item.id)
            ? "expired"
            : !info(within(folder, item.path))?.isFile()
              ? "missing"
              : !item.complete
                ? "partial"
                : "present",
    }));
    const partialFiles = exists
      ? []
      : ["stdout", "stderr"]
          .map((name) => join(step, name))
          .filter((file) => info(file)?.isFile())
          .map((file) => relative(folder, file));
    return {
      path: relative(folder, step),
      exit,
      evidence,
      partial_files: partialFiles,
    };
  });
}

function reproductionLinks(store: RunReader): Map<string, string[]> {
  const children = new Map<string, { run: string; started: number }[]>();
  for (const run of names(store.runs)) {
    const path = join(store.runs, run, "manifest.json");
    if (!info(path)?.isFile()) continue;
    const value = readJson<Manifest>(path);
    if (!value.from) continue;
    const list = children.get(value.from) ?? [];
    list.push(value);
    children.set(value.from, list);
  }
  return new Map(
    Array.from(children, ([key, values]) => [
      key,
      values
        .sort((a, b) => a.started - b.started || a.run.localeCompare(b.run))
        .map(({ run }) => run),
    ]),
  );
}

interface AttemptOutcome extends CaseOutcome {
  number: number;
  started: number;
  steps: ReturnType<typeof readSteps>;
}
interface ReportCase extends LabeledOutcome {
  attempt_history: AttemptOutcome[];
  steps: ReturnType<typeof readSteps>;
}
export interface Report {
  manifest: Manifest;
  state: string;
  finished?: number;
  reason?: string;
  reconciled?: boolean;
  cases: ReportCase[];
  path: string;
  origin: Origin | null;
  follow_ups: string[];
  bindings: Product;
  released: boolean;
  reconciliation: string[];
}

export const nameCase = (row: { case: string; variant: string }) =>
  `${row.case}:${row.variant}`;
export const selectOrigin = (
  run: string,
  rows: LabeledOutcome[],
  selected: Set<string>,
): Origin => ({
  run,
  cases: rows
    .filter((row) => selected.has(nameCase(row)))
    .map(({ case: name, variant, verdict, attempts, reason }) => ({
      case: name,
      variant,
      verdict,
      attempts,
      reason,
    })),
});

export function readRun(
  store: RunReader,
  run: string,
  links?: Map<string, string[]>,
  includeOrigin = true,
): Report {
  const [folder, manifest] = runDir(store, run);
  const resultPath = ["result.json", "interrupted.json"]
    .map((name) => join(folder, name))
    .find(info);
  let result: Pick<Report, "state" | "reason" | "finished" | "reconciled">;
  if (resultPath) result = readJson(resultPath);
  else {
    const live = ownerAlive(manifest.owner);
    result = {
      state:
        live === null ? "owner-unverified" : live ? "running" : "interrupted",
    };
  }
  const deletions = new Set(
    store.deletionRecords(run).map((item) => item.evidence),
  );
  const pendingPath = join(store.retention, "intent.json");
  const pending = info(pendingPath)
    ? readJson<Deletion>(pendingPath)
    : undefined;
  const rows = manifest.cases.map((plan) => {
    const history: AttemptOutcome[] = [];
    const decision = join(caseDir(folder, plan), "result.json");
    let verdict = info(decision) ? readJson<CaseOutcome>(decision) : undefined;
    for (const path of attempts(folder, plan)) {
      const outcomeFile = join(path, "result.json");
      let outcome = info(outcomeFile)
        ? readJson<CaseOutcome>(outcomeFile)
        : undefined;
      const attemptFile = join(path, "attempt.json");
      if (!info(attemptFile)) {
        verdict = outcome ?? verdict;
        continue;
      }
      const started = readJson<{ number: number; started: number }>(
        attemptFile,
      );
      if (started.number !== attemptNumber(path))
        throw new QAError(
          `Attempt sequence does not match its directory: ${basename(path)}`,
        );
      if (!outcome && result.state === "interrupted")
        outcome = { verdict: "error", reason: "Interrupted before verdict." };
      history.push({
        number: started.number,
        started: started.started,
        ...(outcome ?? {
          verdict: "running",
          reason: "Awaiting an attempt verdict.",
        }),
        steps: readSteps(folder, path, deletions, pending),
      });
      if (outcome) verdict = outcome;
    }
    return {
      case: plan.case,
      variant: plan.variant,
      ...(verdict ?? {
        verdict: "not-run",
        reason: "No attempt verdict was recorded.",
      }),
      attempts: history.length,
      attempt_history: history,
      steps: history.at(-1)?.steps ?? [],
    };
  });
  links ??= reproductionLinks(store);
  let origin = manifest.origin ?? null;
  if (includeOrigin && !origin && manifest.from) {
    const previous = join(
      store.runs,
      identifier(manifest.from),
      "manifest.json",
    );
    const previousRows = info(previous)?.isFile()
      ? readRun(store, manifest.from, links, false).cases
      : [];
    origin = selectOrigin(
      manifest.from,
      previousRows,
      new Set(rows.map(nameCase)),
    );
  }
  if (origin) identifier(origin.run);
  const bindings = join(folder, "bindings.json");
  return {
    manifest,
    ...result,
    cases: rows,
    path: folder,
    origin,
    follow_ups: links.get(run) ?? [],
    bindings: info(bindings) ? readJson(bindings) : {},
    released: !!info(join(folder, "released.json")),
    reconciliation: names(join(folder, "reconciliation"))
      .map((name) => join("reconciliation", name, "result.json"))
      .filter((path) => info(join(folder, path))?.isFile()),
  };
}

export function readHistory(store: RunReader): Report[] {
  const links = reproductionLinks(store);
  return names(store.runs)
    .filter((run) => info(join(store.runs, run, "manifest.json")))
    .map((run) => readRun(store, run, links));
}
