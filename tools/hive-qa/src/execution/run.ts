/// <reference lib="esnext.temporal" />

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { release } from "node:os";
import { join, relative } from "node:path";
import {
  type Case,
  Cases,
  catalog,
  inputs,
  ProductFailure,
  selection,
  type Target,
  type WriteIntent,
} from "../cases/cases.ts";
import {
  canonical,
  digest,
  encode,
  equal,
  identity,
  info,
  key,
  names,
  now,
  privateDir,
  publish,
  readJson,
  syncDir,
} from "../platform/files.ts";
import { message, owner, ownerAlive, QAError } from "../platform/linux.ts";
import type { Product } from "../platform/runtime.ts";
import {
  attemptNumber,
  attempts,
  type CaseOutcome,
  caseDir,
  type Manifest,
  nameCase,
  readRun,
  runDir,
  type Slots,
  selectOrigin,
} from "../results/read-run.ts";
import { Recorder } from "../results/record.ts";
import {
  type Evidence,
  parseRecordedJson,
  type Store,
  type Tools,
} from "../results/store.ts";
import { SEED, slug, uuid } from "../sandbox/sandbox.ts";
import { finishCleanup, intentPath } from "./cleanup.ts";
import {
  ACTOR,
  EXTRA,
  Fixture,
  type Fixtures,
  syntheticCreateInput,
  verifyTools,
} from "./fixture.ts";
import { type Reservation, Reservations } from "./reservations.ts";

export interface RunOptions {
  suite?: string;
  cases?: string[];
  failed: boolean;
  previous?: string;
  slots: string[];
  syntheticWrites: boolean;
}
type Plan = Omit<Manifest, "policy">;
const fixtureInputs = () =>
  inputs({
    baseSeed: SEED,
    extraSeed: EXTRA,
    sandbox: join(import.meta.dirname, "../sandbox/sandbox.ts"),
    fixture: join(import.meta.dirname, "fixture.ts"),
  });
const runKey = () => `qa-${key().slice(0, 20)}`;
const slotEntries = (slots: Slots) =>
  Object.entries(slots) as [Target, string][];

function createPlan(
  args: RunOptions,
  store: Store,
  tools: Partial<Tools>,
  defaults: { suite?: string },
): Plan {
  const [data, catalogHash] = catalog();
  let suite = args.cases
    ? null
    : (args.suite ?? defaults.suite ?? "regression");
  let seed = "qa-scope-1";
  let requested = args.cases;
  let previousReport: ReturnType<typeof readRun> | undefined;
  if (args.previous) {
    const [, previous] = runDir(store, args.previous);
    if (args.slots.length)
      throw new QAError("A reproduction must use new fixture slots.");
    if (
      previous.catalog_sha256 !== catalogHash ||
      !equal(previous.inputs, fixtureInputs())
    ) {
      throw new QAError(
        "The frozen reproduction inputs or adapter are unavailable.",
      );
    }
    if (!equal(previous.tools, tools))
      throw new QAError(
        "The frozen reproduction installation or source is unavailable.",
      );
    previousReport = readRun(store, args.previous);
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
    slots[target as Target] = slug(value);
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
    inputs: fixtureInputs(),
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

async function setupFixtures(
  base: string,
  store: Store,
  run: string,
  folder: string,
  manifest: Plan,
  reservation: Reservations,
  tools: Tools,
): Promise<Fixtures> {
  const recorder = new Recorder(
    store,
    run,
    privateDir(join(folder, "environment"), true),
    false,
    120,
  );
  const fixtures: Fixtures = {};
  for (const [target, name] of slotEntries(manifest.slots))
    fixtures[target] = new Fixture(base, name, recorder.capture, reservation);
  const all = Object.values(fixtures);
  if (
    new Set(all.map((fixture) => JSON.stringify(identity(fixture.root))))
      .size !== all.length
  ) {
    throw new QAError(
      "Two named targets resolved to the same directory identity.",
    );
  }
  for (const fixture of all) {
    if (fixture.qa.meta.phase !== "empty") {
      fixture.verify(tools);
      await fixture.qa.assertStopped();
    }
  }
  for (const fixture of all) await fixture.prepare(tools);
  if (
    new Set(all.map((fixture) => fixture.qa.meta.workspace_id)).size !==
    all.length
  ) {
    throw new QAError(
      "Two named targets resolved to the same workspace or storage identity.",
    );
  }
  store.put(
    join(folder, "bindings.json"),
    Object.fromEntries(
      Object.entries(fixtures).map(([target, fixture]) => [
        target,
        {
          ...readJson(reservation.paths[fixture.slug]),
          tools: fixture.qa.meta.tool_versions,
        },
      ]),
    ),
    run,
  );
  return fixtures;
}

async function executeCase(
  store: Store,
  run: string,
  folder: string,
  manifest: Plan,
  plan: Case,
  fixtures: Fixtures,
): Promise<[string, CaseOutcome]> {
  if (plan.requires_approval && !manifest.synthetic_writes) {
    const path = caseDir(folder, plan);
    return [
      path,
      {
        verdict: "blocked",
        reason:
          "Requires explicit --synthetic-writes for the synthetic approval.",
      },
    ];
  }
  const number = Math.max(0, ...attempts(folder, plan).map(attemptNumber)) + 1;
  const path = join(
    caseDir(folder, plan),
    `attempt-${String(number).padStart(4, "0")}`,
  );
  store.startAttempt(
    path,
    {
      case: plan.case,
      variant: plan.variant,
      definition_sha256: plan.definition_sha256,
      number,
      started: now(),
    },
    run,
  );
  const recorder = new Recorder(store, run, path, false, plan.timeout_seconds);
  try {
    await new Cases({
      target: (name) => {
        const fixture = fixtures[name as Target];
        if (!fixture)
          throw new QAError(`The run has no fixture for target ${name}.`);
        return fixture.forCase(recorder.capture);
      },
      recordWrite: (intent) =>
        store.put(join(path, "write-intent.json"), intent, run),
    }).runAction(plan.action, plan.variant);
    return [
      path,
      {
        verdict: "passed",
        reason: "All action assertions and mandatory raw steps completed.",
        assertions: plan.assertions.map((name) => ({ name, status: "passed" })),
      },
    ];
  } catch (error) {
    return [
      path,
      {
        verdict: error instanceof ProductFailure ? "failed" : "error",
        reason: message(error).slice(0, 1000),
      },
    ];
  }
}

export const caseExecution = { execute: executeCase };

async function cleanupFixtures(
  base: string,
  store: Store,
  run: string,
  folder: string,
  fixtures: Fixtures,
  manifest: Plan,
  reservation: Reservations,
) {
  const recorder = new Recorder(
    store,
    run,
    privateDir(join(folder, "cleanup"), true),
    true,
  );
  for (const [target] of slotEntries(manifest.slots)) {
    await finishCleanup(
      base,
      store,
      folder,
      reservation,
      target,
      !manifest.persistent.includes(target),
      fixtures[target],
      recorder.capture,
    );
  }
}

function endRun(
  store: Store,
  run: string,
  folder: string,
  outcome: { state: string; reason?: string; reconciled?: boolean },
  releaseReason?: "execution-not-started",
) {
  const result = join(folder, "result.json");
  if (!info(result))
    store.put(
      result,
      { ...outcome, reason: outcome.reason?.slice(0, 1000), finished: now() },
      run,
      true,
    );
  store.put(
    join(folder, "released.json"),
    { timestamp: now(), reason: releaseReason },
    run,
    true,
  );
}

function recordInterruption(
  store: Store,
  run: string,
  folder: string,
  reason: string,
) {
  const path = join(folder, "interrupted.json");
  if (!info(path))
    store.put(
      path,
      { state: "interrupted", reason: reason.slice(0, 1000), finished: now() },
      run,
      true,
    );
}

export async function runPlan(
  args: RunOptions,
  base: string,
  store: Store,
  tools: Partial<Tools>,
  defaults: { suite?: string },
): Promise<number> {
  const manifest = createPlan(args, store, tools, defaults);
  const run = manifest.run;
  const reservation = new Reservations(store, base, manifest.slots, run);
  const folder = store.startRun(
    run,
    (policy) => ({ ...manifest, policy }),
    reservation.initialPublication(manifest.owner),
  );
  console.log(`Run ${run}`);
  try {
    const unlock = reservation.acquire();
    try {
      const verified = verifyTools(tools);
      for (const name of Object.values(manifest.slots)) {
        const candidate = join(base, "hive-qa-sandboxes", name);
        if (
          info(candidate) &&
          !info(join(candidate, ".managed-qa.json"))?.isFile()
        ) {
          throw new QAError(`Refusing to adopt the existing sandbox ${name}.`);
        }
      }
      try {
        reservation.claim();
        const fixtures = await setupFixtures(
          base,
          store,
          run,
          folder,
          manifest,
          reservation,
          verified,
        );
        const verdicts: string[] = [];
        for (const plan of manifest.cases) {
          const [path, outcome] = await caseExecution.execute(
            store,
            run,
            folder,
            manifest,
            plan,
            fixtures,
          );
          store.putVerdict(path, { ...outcome, finished: now() }, run);
          verdicts.push(outcome.verdict);
          if (outcome.verdict === "error") {
            throw new QAError(
              "An attempt has an evidence or runtime error; preserve its targets for reconciliation.",
            );
          }
        }
        await cleanupFixtures(
          base,
          store,
          run,
          folder,
          fixtures,
          manifest,
          reservation,
        );
        endRun(store, run, folder, { state: "completed" });
        return verdicts.every((verdict) =>
          ["passed", "skipped"].includes(verdict),
        )
          ? 0
          : 1;
      } catch (error) {
        if (reservation.verifyUnstarted(manifest.owner) === "prepared")
          throw error;
        recordInterruption(store, run, folder, message(error));
        console.error(`${run} interrupted: ${message(error)}`);
        return 1;
      }
    } finally {
      unlock();
    }
  } catch (error) {
    if (reservation.verifyUnstarted(manifest.owner) !== "prepared") throw error;
    endRun(store, run, folder, { state: "blocked", reason: message(error) });
    console.error(`${run} blocked: ${message(error)}`);
    return 1;
  }
}

interface ObservedWrite {
  state: string;
  reason?: string;
  receipt?: Product;
  recovery?: Product | null;
}
type ReconciledWrite = ObservedWrite & { intent: WriteIntent };
type PriorWrite = { attempt: string; write: ReconciledWrite };

function recoveryRecord<T = Product>(path: string): T {
  const file = info(path);
  if (!file?.isFile() || file.size > 64 * 1024)
    throw new QAError("Cannot read the original recovery record.");
  return readJson<T>(path);
}

function approvalInstant(value: unknown): Temporal.Instant | undefined {
  if (
    typeof value !== "string" ||
    value.length > 35 ||
    !/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:[0-5]\d(?:\.\d{1,9})?(?:z|[+-]\d{2}:\d{2})$/i.test(
      value,
    )
  )
    return;
  try {
    return Temporal.Instant.from(value);
  } catch {
    return;
  }
}

function readIssueInput(path: string, limit: number): Product {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(canonical(path), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const file = fs.fstatSync(fd);
    if (file.isFile() && file.size <= limit) {
      const bytes = Buffer.alloc(file.size + 1);
      const count = fs.readSync(fd, bytes);
      if (count === file.size)
        return parseRecordedJson(bytes.subarray(0, count)) as Product;
    }
    throw new QAError("Cannot read the original Issue input record.");
  } finally {
    fs.closeSync(fd);
  }
}

function verifyIssueApproval(
  approval: Product,
  expected: ReturnType<typeof syntheticCreateInput>["approval"],
  started: Temporal.Instant,
): void {
  const { decision, evidence, ...extra } = approval;
  const { valid_from, expires_at, bot_id, ...binding } = evidence ?? {};
  if (
    decision !== "allow" ||
    Object.keys(extra).length ||
    (bot_id !== undefined && bot_id !== null) ||
    !equal(binding, expected)
  )
    throw new QAError(
      "The original Issue body or approval does not match the request.",
    );
  const from = approvalInstant(valid_from);
  const until = approvalInstant(expires_at);
  if (
    !from ||
    !until ||
    Temporal.Instant.compare(from, started) > 0 ||
    Temporal.Instant.compare(started, until) >= 0
  )
    throw new QAError(
      "The original Issue approval was not valid at the recorded invocation time.",
    );
}

function verifyIssueIntent(
  root: string,
  binding: Reservation | undefined,
  fixture: Fixture | undefined,
  intent: WriteIntent,
  attempt: string,
): string {
  const scope = binding?.scope;
  if (
    intent.kind !== "issue" ||
    intent.purpose !== "replay" ||
    intent.actor !== ACTOR ||
    uuid(intent.request_id) !== intent.request_id ||
    binding?.phase !== "bound" ||
    binding.generation !== intent.generation ||
    !scope ||
    scope.workspace_id !== intent.workspace_id ||
    scope.records.area !== intent.area_id ||
    scope.workspace_root !== join(root, ".local/share/hive-qa/workspace")
  )
    throw new QAError(
      "The Issue write intent does not match its original bound slot.",
    );
  const input = syntheticCreateInput(
    root,
    "issue",
    intent.request_id,
    intent.workspace_id,
    intent.area_id,
  );
  const steps = join(attempt, "steps");
  const creates = names(steps).filter((name) =>
    /^\d+-issue-create$/.test(name),
  );
  if (creates.length !== 1)
    throw new QAError(
      "Cannot identify the original Issue creation invocation.",
    );
  const step = join(steps, creates[0]);
  const { argv, started } = readIssueInput(
    join(step, "invocation.json"),
    64 * 1024,
  );
  if (
    intent.fingerprint !== input.fingerprint ||
    intent.body_sha256 !== input.bodyHash ||
    !equal(argv, [
      join(root, "bin/hive"),
      "--json",
      "--agent",
      "--agent-role",
      "overlord",
      ...input.args,
    ])
  )
    throw new QAError(
      "The Issue write intent does not match the original request input.",
    );
  const milliseconds = typeof started === "number" ? started * 1000 : NaN;
  if (
    !Number.isFinite(milliseconds) ||
    milliseconds < 0 ||
    milliseconds > 8.64e15
  )
    throw new QAError("Cannot verify the original Issue invocation time.");
  // Once cleanup has removed the fixture, only independently verified prior
  // recovery can proceed. Its Hive receipt checked original approval at
  // creation, but the removed approval window cannot be read again.
  if (fixture) {
    const body = info(input.bodyPath);
    if (
      !body?.isFile() ||
      body.size > 64 * 1024 ||
      digest(input.bodyPath) !== input.bodyHash
    )
      throw new QAError(
        "The original Issue body or approval does not match the request.",
      );
    verifyIssueApproval(
      readIssueInput(input.evidencePath, 16 * 1024), // Hive MAX_DECLARATION_BYTES.
      input.approval,
      Temporal.Instant.fromEpochMilliseconds(Math.round(milliseconds)),
    );
  }
  return step;
}

function originalIssueCandidate(intent: WriteIntent, step: string) {
  const stdout = join(step, "stdout");
  if (!info(stdout)) return;
  let recorded: Product;
  try {
    recorded = recoveryRecord(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const { data, context } = recorded;
  if (
    recorded.ok !== true ||
    recorded.command !== "issue create" ||
    data?.kind !== "issue.create" ||
    data.outcome !== "confirmed" ||
    data.request_id !== intent.request_id ||
    data.result?.area_id !== intent.area_id ||
    context?.workspace_id !== intent.workspace_id ||
    context.scope?.area_id !== intent.area_id ||
    context.scope.issue_id !== data.result.issue_id ||
    typeof data.confirmed_commit !== "string" ||
    context.db_commit !== data.confirmed_commit
  )
    return;
  return {
    issue: uuid(data.result.issue_id),
    commit: data.confirmed_commit,
    result: data.result,
  };
}

type IssueCandidate = NonNullable<ReturnType<typeof originalIssueCandidate>>;

function matchesIssueReceipt(
  receipt: Product | undefined,
  intent: WriteIntent,
  candidate: IssueCandidate,
): boolean {
  return (
    receipt?.outcome === "confirmed" &&
    receipt.kind === "issue.create" &&
    receipt.request_id === intent.request_id &&
    receipt.confirmed_commit === candidate.commit &&
    equal(receipt.result, candidate.result)
  );
}

function matchesIssueContext(
  context: Product | undefined,
  intent: WriteIntent,
  candidate: IssueCandidate,
): boolean {
  return (
    context?.workspace_id === intent.workspace_id &&
    context.scope?.area_id === intent.area_id &&
    context.scope.issue_id === candidate.issue
  );
}

function recordedRecoveryOutput(
  folder: string,
  attempt: string,
  name: string,
  argvPrefix: string[],
): Product | undefined {
  const steps = join(attempt, "steps");
  const recorded = names(steps).filter((step) => step.endsWith(`-${name}`));
  // A later result can carry forward a receipt from an earlier attempt.
  if (!recorded.length) return;
  if (recorded.length !== 1)
    throw new QAError("The prior recovery command is ambiguous.");
  const step = join(steps, recorded[0]);
  const stdout = join(step, "stdout");
  const { argv } = recoveryRecord(join(step, "invocation.json"));
  const exit = recoveryRecord(join(step, "exit.json"));
  const evidence = recoveryRecord(join(step, "evidence.json"));
  const capture = info(stdout);
  if (
    !Array.isArray(argv) ||
    !equal(argv.slice(0, argvPrefix.length), argvPrefix) ||
    exit.process_exit !== 0 ||
    exit.collection_error !== null ||
    !capture?.isFile() ||
    capture.size > 64 * 1024 ||
    !Array.isArray(evidence) ||
    !evidence.some(
      (item) =>
        item?.path === relative(folder, stdout) &&
        item.grade === "private_raw" &&
        item.complete === true &&
        item.length === capture.size &&
        item.sha256 === digest(stdout),
    )
  )
    throw new QAError("Cannot verify the prior recovery command capture.");
  return recoveryRecord(stdout);
}

function verifiedPriorIssue(
  folder: string,
  root: string,
  intent: WriteIntent,
  issueStep: string,
  prior: PriorWrite[],
): ObservedWrite {
  const candidate = originalIssueCandidate(intent, issueStep);
  const hive = join(root, "bin/hive");
  const workspace = join(root, ".local/share/hive-qa/workspace");
  let verified: ObservedWrite | undefined;
  const state = prior[0].write.state;
  for (const { attempt, write } of prior) {
    if (!equal(write.intent, intent) || write.state !== state)
      throw new QAError(
        "The prior reconciliation differs from the original Issue request.",
      );
    if (
      state === "committed" &&
      candidate &&
      matchesIssueReceipt(write.receipt, intent, candidate)
    ) {
      const output = recordedRecoveryOutput(
        folder,
        attempt,
        "inspect-original-receipt",
        [
          hive,
          "--json",
          "operation",
          "show",
          intent.request_id,
          "--area",
          intent.area_id,
          "--issue",
          candidate.issue,
          "--actor",
          intent.actor,
        ],
      );
      if (output) {
        if (
          output.ok !== true ||
          output.command !== "operation show" ||
          !matchesIssueContext(output.context, intent, candidate) ||
          !equal(output.data, write.receipt)
        )
          throw new QAError(
            "The prior receipt differs from the captured Issue inspection.",
          );
        verified = write;
      }
    } else if (state === "not_committed" && !candidate) {
      const recovery = write.recovery;
      if (
        recovery?.outcome !== "rolled_back" ||
        recovery.workspace_id !== intent.workspace_id ||
        recovery.workspace_root !== workspace ||
        recovery.state !== "stopped" ||
        recovery.process_exit !== "pidfd_verified" ||
        recovery.pending_request !== "unrecorded"
      )
        throw new QAError(
          "The prior rollback differs from the original Workspace recovery.",
        );
      const output = recordedRecoveryOutput(folder, attempt, "recover", [
        hive,
        "--json",
        "--workspace",
        workspace,
        "workspace",
        "recover",
        "--dolt-bin",
        join(root, "bin/dolt"),
      ]);
      if (output) {
        if (
          output.ok !== true ||
          output.command !== "workspace recover" ||
          !equal(output.data, recovery)
        )
          throw new QAError(
            "The prior rollback differs from the captured Workspace recovery.",
          );
        verified = write;
      }
    } else {
      throw new QAError(
        "The prior receipt does not match the original Issue request, result and commit.",
      );
    }
  }
  if (!verified)
    throw new QAError(
      "The original capture for the prior Issue recovery is unavailable.",
    );
  return verified;
}

async function observeReceipt(
  fixture: Fixture,
  intent: WriteIntent,
  issueStep?: string,
): Promise<ObservedWrite> {
  const qa = fixture.qa;
  const pending = join(qa.workspaceState(), "pending-request.json");
  let recovery = null;
  if (info(pending)) {
    const marker = readJson(pending);
    if (
      marker.request_id !== intent.request_id ||
      marker.fingerprint !== intent.fingerprint ||
      marker.kind !== `${intent.kind}.create` ||
      marker.workspace_id !== intent.workspace_id ||
      marker.area_id !== intent.area_id
    ) {
      return {
        state: "unresolved",
        reason: "Pending record does not match the original exact request.",
      };
    }
    const unlock = fixture.commandLock();
    try {
      if (qa.meta.phase !== "stopped") await qa.stop();
      recovery = await qa.lifecycle("recover", ["--dolt-bin", qa.dolt]);
      if (recovery.outcome === "rolled_back")
        return { state: "not_committed", recovery };
    } finally {
      unlock();
    }
  }
  if (!issueStep) {
    return {
      state: "unresolved",
      recovery,
      reason: "No supported exact online receipt lookup for this write kind.",
    };
  }
  // Captured stdout only locates the target. Hive must verify the exact
  // request and its committed effect before this attempt can release anything.
  const candidate = originalIssueCandidate(intent, issueStep);
  if (!candidate)
    return {
      state: "unresolved",
      recovery,
      reason: "The original Issue creation output did not identify its target.",
    };
  if (qa.meta.phase === "stopped") {
    const unlock = fixture.commandLock();
    try {
      await fixture.start();
    } finally {
      unlock();
    }
  }
  const live = await qa.status();
  if (live.hive.pending_request !== "unrecorded") {
    return {
      state: "unresolved",
      reason: "A pending request needs verified-stop recovery.",
    };
  }
  const commit = live.hive.committed_identity.dolt_commit;
  const invocation = randomUUID();
  const stamp = Date.now();
  const proof = {
    version: 1,
    workspace_id: intent.workspace_id,
    bot_id: null,
    evidence_id: invocation,
    revision: "qa-v1",
    source_ref: "hive-qa-fixture",
    issuer_ref: ACTOR,
    actor_ref: intent.actor,
    area_id: intent.area_id,
    issue_id: candidate.issue,
    operations: ["inspect_operation_receipt"],
    record: {
      kind: "operation_receipt",
      id: intent.request_id,
      revision: commit,
    },
    invocation_id: invocation,
    db_commit: commit,
    valid_from: new Date(stamp - 60_000).toISOString(),
    expires_at: new Date(stamp + 3_600_000).toISOString(),
    withdrawn: false,
  };
  const evidence = join(
    privateDir(join(fixture.root, "tmp/qa-inputs"), true),
    `inspect-${invocation}.json`,
  );
  publish(evidence, encode(proof));
  const { data, context } = await fixture.cli(
    "inspect-original-receipt",
    [
      "operation",
      "show",
      intent.request_id,
      "--area",
      intent.area_id,
      "--issue",
      candidate.issue,
      "--actor",
      intent.actor,
      "--invocation-id",
      invocation,
      "--evidence-file",
      evidence,
    ],
    { explicit: true },
  );
  const verified =
    matchesIssueContext(context, intent, candidate) &&
    context.db_commit === commit &&
    matchesIssueReceipt(data, intent, candidate);
  return {
    state: verified ? "committed" : "unresolved",
    ...(verified
      ? {}
      : { reason: "Hive did not confirm the original Issue creation result." }),
    receipt: data,
  };
}

export async function cleanSlot(
  base: string,
  store: Store,
  name: string,
  tools: Partial<Tools>,
) {
  slug(name);
  const run = runKey();
  const slots = { a: name };
  const manifest: Plan = {
    schema: 1,
    run,
    suite: "environment-clean",
    cases: [],
    slots,
    persistent: [],
    inputs: fixtureInputs(),
    tools,
    started: now(),
    owner: owner(),
  };
  const reservation = new Reservations(store, base, slots, run);
  const folder = store.startRun(
    run,
    (policy) => ({ ...manifest, policy }),
    reservation.initialPublication(manifest.owner),
  );
  try {
    const unlock = reservation.acquire();
    try {
      const recorder = new Recorder(
        store,
        run,
        privateDir(join(folder, "cleanup"), true),
        true,
      );
      const fixture = new Fixture(
        base,
        name,
        recorder.capture,
        reservation,
        true,
      );
      fixture.verify(tools);
      if (fixture.qa.meta.phase !== "stopped")
        throw new QAError(
          "Explicit clean requires an already stopped managed sandbox.",
        );
      try {
        reservation.claim();
        fixture.bind();
        await cleanupFixtures(
          base,
          store,
          run,
          folder,
          { a: fixture },
          manifest,
          reservation,
        );
        endRun(store, run, folder, { state: "completed" });
      } catch (error) {
        if (reservation.verifyUnstarted(manifest.owner) !== "prepared")
          recordInterruption(store, run, folder, message(error));
        throw error;
      }
    } finally {
      unlock();
    }
  } catch (error) {
    if (reservation.verifyUnstarted(manifest.owner) === "prepared")
      endRun(store, run, folder, { state: "blocked", reason: message(error) });
    throw error;
  }
  return { run, cleaned: name };
}

export async function reconcile(
  base: string,
  store: Store,
  run: string,
): Promise<number> {
  const [folder, manifest] = runDir(store, run);
  if (manifest.run !== run)
    throw new QAError("Run manifest does not match its directory.");
  function alreadyReleased(): boolean {
    const state = store.releaseStatus(run);
    if (state === "absent") return false;
    if (state === "unverified")
      throw new QAError(
        "Cannot verify the original release record. Its reservations and evidence remain protected.",
      );
    if (state === "execution-not-started") {
      syncDir(folder);
      console.log("[]");
      return true;
    }
    throw new QAError("The original reservations have already been released.");
  }
  if (alreadyReleased()) return 0;
  const reservation = new Reservations(store, base, manifest.slots, run);
  const unlock = reservation.acquire();
  try {
    if (alreadyReleased()) return 0;
    const phase = reservation.verifyUnstarted(manifest.owner);
    if (phase) {
      // The prepared run is already visible while its owner acquires slots.
      if (phase === "prepared" && ownerAlive(manifest.owner) !== false)
        throw new QAError(
          "Cannot prove the prepared run's original owner has stopped.",
        );
      syncDir(store.runs);
      const reason =
        "Reservation preparation was interrupted before fixture execution.";
      recordInterruption(store, run, folder, reason);
      endRun(
        store,
        run,
        folder,
        { state: "interrupted", reason, reconciled: true },
        "execution-not-started",
      );
      console.log("[]");
      return 0;
    }
    reservation.requireClaims();
    const directory = privateDir(join(folder, "reconciliation"), true);
    const attempt = privateDir(join(directory, key()), true);
    const recorder = new Recorder(store, run, attempt, true);
    const fixtures: Fixtures = {};
    const bindings: Partial<Record<Target, Reservation>> = {};
    for (const [target, slot] of slotEntries(manifest.slots)) {
      const original = readJson<Reservation>(reservation.paths[slot]);
      bindings[target] = original;
      const root = join(base, "hive-qa-sandboxes", slot);
      if (info(intentPath(folder, target))?.isFile() && !info(root)) continue;
      const fixture = new Fixture(
        base,
        slot,
        recorder.capture,
        reservation,
        true,
      );
      fixture.reconcileBinding(original);
      fixture.verify(manifest.tools);
      fixtures[target] = fixture;
    }
    recordInterruption(
      store,
      run,
      folder,
      "Original runner released its lock without a result.",
    );
    const paths = manifest.cases
      .flatMap((plan) => attempts(folder, plan).map((path) => ({ path, plan })))
      .filter(({ path }) => info(join(path, "attempt.json")));
    for (const { path } of paths) {
      for (const name of names(join(path, "steps"))) {
        const step = join(path, "steps", name);
        const metadata = join(step, "evidence.json");
        if (info(metadata)) continue;
        const published = now();
        const raw = ["stdout", "stderr"]
          .map((name) => join(step, name))
          .filter((file) => info(file)?.isFile())
          .map(
            (file): Evidence => ({
              id: key(),
              path: relative(folder, file),
              grade: "private_raw",
              producer: "subprocess",
              length: fs.lstatSync(file).size,
              sha256: digest(file),
              complete: false,
              missing_reason: "completion not observed",
              published,
              expires: published + manifest.policy.private_raw_seconds,
            }),
          );
        if (raw.length) store.put(metadata, raw, run, true);
      }
      const result = join(path, "result.json");
      if (!info(result))
        store.put(
          result,
          {
            verdict: "error",
            finished: now(),
            reason: "Interrupted attempt; original exit observation retained.",
          },
          run,
          true,
        );
    }
    const prior = names(directory)
      .map((name) => join(directory, name))
      .filter((attempt) => info(join(attempt, "result.json")));
    const results: ReconciledWrite[] = [];
    for (const { path, plan } of paths) {
      const written = join(path, "write-intent.json");
      if (
        !info(written) ||
        ["passed", "failed"].includes(
          readJson<CaseOutcome>(join(path, "result.json")).verdict,
        )
      )
        continue;
      const intent = recoveryRecord<WriteIntent>(written);
      let observation: ObservedWrite;
      try {
        const previous = prior.flatMap((attempt) => {
          const { writes } = recoveryRecord<{ writes: ReconciledWrite[] }>(
            join(attempt, "result.json"),
          );
          if (!Array.isArray(writes))
            throw new QAError("Cannot read the prior reconciliation results.");
          return writes
            .filter(
              (write) =>
                ["committed", "not_committed"].includes(write?.state) &&
                write.intent?.request_id === intent.request_id,
            )
            .map((write) => ({ attempt, write }));
        });
        if (plan.action === "issue_replay") {
          const slot = manifest.slots.a;
          if (!slot || manifest.synthetic_writes !== true)
            throw new QAError(
              "The original plan does not bind an approved Issue replay slot.",
            );
          const root = join(base, "hive-qa-sandboxes", slot);
          const step = verifyIssueIntent(
            root,
            bindings.a,
            fixtures.a,
            intent,
            path,
          );
          if (previous.length)
            observation = verifiedPriorIssue(
              folder,
              root,
              intent,
              step,
              previous,
            );
          else if (fixtures.a)
            observation = await observeReceipt(fixtures.a, intent, step);
          else
            throw new QAError("Original generation or Workspace unavailable.");
        } else {
          const completed = previous.find(
            ({ write }) =>
              write.state === "not_committed" && equal(write.intent, intent),
          );
          const original = Object.values(fixtures).find(
            (fixture) =>
              fixture.generation === intent.generation &&
              fixture.qa.meta.workspace_id === intent.workspace_id,
          );
          if (completed) observation = completed.write;
          else if (original)
            observation = await observeReceipt(original, intent);
          else
            throw new QAError("Original generation or Workspace unavailable.");
        }
      } catch (error) {
        observation = {
          state: "unresolved",
          reason: message(error).slice(0, 1800),
        };
      }
      results.push({ intent, ...observation });
    }
    store.put(
      join(attempt, "result.json"),
      { observed: now(), writes: results },
      run,
      true,
    );
    if (results.some((item) => item.state === "unresolved")) {
      console.log(JSON.stringify(results, null, 2));
      return 1;
    }
    await cleanupFixtures(
      base,
      store,
      run,
      folder,
      fixtures,
      manifest,
      reservation,
    );
    endRun(store, run, folder, { state: "interrupted", reconciled: true });
    console.log(JSON.stringify(results, null, 2));
    return 0;
  } finally {
    unlock();
  }
}

export function triage(
  store: Store,
  run: string,
  name: string,
  reason: string,
  assigned: string,
  followUp?: string,
): string {
  const [folder, manifest] = runDir(store, run);
  if (
    !manifest.cases.some(
      (plan) => name === plan.case || name === nameCase(plan),
    )
  )
    throw new QAError("Triage case is not in the original plan.");
  const path = join(privateDir(join(folder, "triage"), true), `${key()}.json`);
  store.put(path, {
    case: name,
    owner: assigned.slice(0, 240),
    reason: reason.slice(0, 1800),
    follow_up: followUp ?? null,
    timestamp: now(),
  });
  return path;
}
