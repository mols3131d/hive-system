import { release } from "node:os";
import { join } from "node:path";
import { catalog, inputs, selection, type Target } from "../cases/cases.ts";
import { equal, key, now } from "../platform/files.ts";
import { owner, QAError } from "../platform/linux.ts";
import {
  type Manifest,
  nameCase,
  readRun,
  runDir,
  type Slots,
  selectOrigin,
} from "../results/read-run.ts";

export interface RunOptions {
  suite?: string;
  cases?: string[];
  failed: boolean;
  previous?: string;
  slots: string[];
  syntheticWrites: boolean;
}

interface FixtureSources {
  baseSeed: string;
  extraSeed: string;
  slug(name: string): string;
}

export type Plan = Omit<Manifest, "policy">;
const fixtureInputs = ({ baseSeed, extraSeed }: FixtureSources) =>
  inputs({
    baseSeed,
    extraSeed,
    sandbox: join(import.meta.dirname, "../sandbox/sandbox.ts"),
    prepareFixture: join(import.meta.dirname, "../sandbox/prepare-fixture.ts"),
    fixture: join(import.meta.dirname, "fixture.ts"),
  });
const runKey = () => `qa-${key().slice(0, 20)}`;

export function createPlan(
  args: RunOptions,
  reader: Parameters<typeof readRun>[0],
  tools: Plan["tools"],
  defaults: { suite?: string },
  fixture: FixtureSources,
): Plan {
  const [data, catalogHash] = catalog();
  let suite = args.cases
    ? null
    : (args.suite ?? defaults.suite ?? "regression");
  let seed = "qa-scope-1";
  let requested = args.cases;
  let previousReport: ReturnType<typeof readRun> | undefined;
  if (args.previous) {
    const [, previous] = runDir(reader, args.previous);
    if (args.slots.length)
      throw new QAError("A reproduction must use new fixture slots.");
    if (
      previous.catalog_sha256 !== catalogHash ||
      !equal(previous.inputs, fixtureInputs(fixture))
    ) {
      throw new QAError(
        "The frozen reproduction inputs or adapter are unavailable.",
      );
    }
    if (!equal(previous.tools, tools))
      throw new QAError(
        "The frozen reproduction installation or source is unavailable.",
      );
    previousReport = readRun(reader, args.previous);
    const available = new Set(previous.cases.map(nameCase));
    if (args.failed) {
      requested = previousReport.cases
        .filter((item) => item.verdict === "failed")
        .map(nameCase);
      if (!requested.length)
        throw new QAError("Previous run has no product failures to reproduce.");
    }
    if (!requested?.length)
      throw new QAError("Select --failed or a case from the previous plan.");
    requested = requested.map((name) =>
      name.includes(":") ? name : `${name}:default`,
    );
    if (requested.some((name) => !available.has(name)))
      throw new QAError(
        "A reproduction case must belong to the previous plan.",
      );
    if (!previous.seed)
      throw new QAError("The original plan did not record a fixture seed.");
    seed = previous.seed;
    suite = null;
  }
  const cases = selection(data, suite, requested);
  const origin =
    previousReport && args.previous
      ? selectOrigin(
          args.previous,
          previousReport.cases,
          new Set(cases.map(nameCase)),
        )
      : null;
  const run = runKey();
  const needed = Array.from(
    new Set(cases.flatMap((plan) => plan.targets)),
  ).sort();
  const slots: Slots = Object.fromEntries(
    needed.map((target) => [target, `${run}-${target}`]),
  );
  const persistent: Target[] = [];
  for (const slot of args.slots) {
    const [target, value, extra] = slot.split("=");
    if (
      !needed.includes(target as Target) ||
      !value ||
      extra !== undefined ||
      persistent.includes(target as Target)
    ) {
      throw new QAError(
        "Each --slot must provide a unique planned a/b=SLUG binding.",
      );
    }
    slots[target as Target] = fixture.slug(value);
    persistent.push(target as Target);
  }
  if (new Set(Object.values(slots)).size !== Object.keys(slots).length)
    throw new QAError("Plan targets cannot share a sandbox slot.");
  return {
    schema: 1,
    run,
    suite,
    cases,
    slots,
    persistent,
    catalog_sha256: catalogHash,
    seed,
    inputs: fixtureInputs(fixture),
    tools,
    from: args.previous ?? null,
    origin,
    owner: owner(),
    synthetic_writes: args.syntheticWrites,
    started: now(),
    kernel: release(),
    runner_version: 1,
  };
}

export function createCleanPlan(
  name: string,
  tools: Plan["tools"],
  fixture: FixtureSources,
): Plan {
  const slot = fixture.slug(name);
  const run = runKey();
  return {
    schema: 1,
    run,
    suite: "environment-clean",
    cases: [],
    slots: { a: slot },
    persistent: [],
    inputs: fixtureInputs(fixture),
    tools,
    started: now(),
    owner: owner(),
  };
}
