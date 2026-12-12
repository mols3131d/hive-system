// Operator-only rehearsal on a fresh named fixture. Run each phase in a new
// process. Only the final oracle reads previous evidence. No model calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { config, toolPaths } from "../src/config/config.ts";
import { EXTRA, uuid7, verifyTools } from "../src/execution/fixture.ts";
import {
  acquireLock,
  canonical,
  equal,
  info,
  names,
  privateDir,
  readJson,
} from "../src/platform/files.ts";
import type { Product } from "../src/platform/runtime.ts";
import {
  platform,
  Sandbox,
  seed,
  uuid,
  writeJson,
} from "../src/sandbox/sandbox.ts";

import { checkedOutput, requireOrder, written } from "./handoff-evidence.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string" },
    config: { type: "string" },
    "policy-root": { type: "string" },
    issue: { type: "string" },
    "synthetic-writes": { type: "boolean" },
  },
});
const [phase] = positionals;
assert.ok(
  positionals.length === 1 &&
    ["start", "record", "resume", "verify"].includes(phase),
);
assert.equal(
  !!values["synthetic-writes"],
  phase === "record",
  "Use --synthetic-writes only for record.",
);
if (phase === "start") assert.equal(values.issue, undefined);
const selected = phase === "start" ? undefined : uuid(values.issue);
const base = values.base ?? assert.fail("Supply --base on private WSL ext4.");
const configPath =
  values.config ?? assert.fail("Supply --config with verified installations.");
const policy = canonical(
  values["policy-root"] ??
    assert.fail("Supply --policy-root at the descriptor pin."),
);
process.umask(0o077);
platform(base);
const tools = verifyTools(toolPaths(config(configPath, true)[1], configPath));
const parent = privateDir(
  join(privateDir(base), "hive-qa-sandboxes"),
  phase === "start",
);
const path = join(parent, "handoff");
if (phase === "start") fs.mkdirSync(path, { mode: 0o700 });
privateDir(path);
assert.ok(!info(join(path, ".managed-qa.json")));
const unlock = acquireLock(
  join(path, ".hive-qa.lock"),
  phase === "start",
  false,
);
const qa = new Sandbox(path, "handoff", phase);
const log = qa.log ?? assert.fail("Missing named evidence.");
const overlord = ["--agent", "--agent-role", "overlord"];
const drone = ["--agent"];

async function call(
  step: string,
  args: string[],
  expected: 0 | 2 | 6 | 7 = 0,
): Promise<Product> {
  const [exit, out] = await qa.invoke(
    step,
    [qa.hive, "--json", "--work-root", qa.work, ...args],
    qa.work,
  );
  assert.equal(exit, expected, step);
  const reply = JSON.parse(out.toString());
  assert.equal(reply.ok, exit === 0);
  if (exit === 0)
    assert.equal(
      reply.context?.workspace_id ?? reply.data.workspace_id,
      qa.meta.workspace_id,
    );
  else {
    const errors = {
      2: "INVALID_ARGUMENT",
      6: "UNAUTHORIZED",
      7: "AUTHORITY_UNVERIFIED",
    };
    assert.ok(expected !== 0);
    assert.equal(reply.error.code, errors[expected]);
    assert.ok(!("data" in reply));
  }
  return reply;
}

async function start() {
  // Reuse the managed SQL in an independent manual slot. Random Issue and
  // Artifact IDs stay out of sandbox metadata and the consumer directory.
  assert.ok(
    !info(
      join(import.meta.dirname, "../../../agents-configs/skills/hive-workflow"),
    ),
  );
  const extra = seed(fs.readFileSync(EXTRA, "utf8"), {
    ...qa.fixture,
    other_area: uuid7(),
    other_revision: uuid7(),
    issue: uuid7(),
    issue_revision: uuid7(),
    artifact: uuid7(),
    artifact_revision: uuid7(),
  });
  await qa.prepare(
    {
      sourceSha: tools.hive_source_sha,
      hiveBin: tools.hive,
      doltBin: tools.dolt,
    },
    "handoff",
    extra,
  );
  qa.validatePaths();
  await qa.start(undefined, { retryAutomaticPort: true });
  assert.match(await qa.checked("help", [qa.hive, "--help"]), /Usage:/);
}

function provenance() {
  return {
    evidence_id: randomUUID(),
    revision: "1",
    issuer_ref: "fixture-operator",
    source_ref: "fixture-observation",
    valid_from: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    withdrawn: false,
  };
}

async function snapshot() {
  const data = await qa.lifecycle("doctor", qa.target(), qa.reader());
  assert.equal(data.working_set.staged, "clean");
  assert.equal(data.working_set.working, "clean");
  return { working: data.working_set, committed: data.committed_identity };
}

async function verifyHolder(issue: Product, decision: Product) {
  const shown = await call("in-progress", ["issue", "show", issue.id]);
  const { db_commit, workspace_id } = shown.context;
  const { claim_id, holder_ref, issue_revision } = decision.result;
  assert.equal(decision.confirmed_commit, db_commit);
  assert.equal(shown.data.issue.revision, issue_revision);
  assert.equal(shown.data.claim_id, claim_id);
  const request = decision.request_id;
  const invocation = randomUUID();
  const file = join(log, "receipt.json");
  writeJson(file, {
    version: 1,
    workspace_id,
    area_id: issue.area_id,
    issue_id: issue.id,
    actor_ref: "coordinator",
    invocation_id: invocation,
    db_commit,
    operations: ["inspect_operation_receipt"],
    record: { kind: "operation_receipt", id: request, revision: db_commit },
    ...provenance(),
  });
  const receipt = await call("owner", [
    "operation",
    "show",
    request,
    "--actor",
    "coordinator",
    "--area",
    issue.area_id,
    "--issue",
    issue.id,
    "--invocation-id",
    invocation,
    "--evidence-file",
    file,
  ]);
  assert.equal(receipt.context.db_commit, db_commit);
  assert.equal(receipt.data.kind, "issue.claim");
  assert.equal(receipt.data.current_claim.claim_id, claim_id);
  assert.equal(receipt.data.current_claim.holder_ref, holder_ref);
}

async function record(issue: Product) {
  const area = qa.fixture.area;
  const holder = "synthetic-script";
  let revision = issue.revision;
  // Only these fixed requests in the synthetic slot receive decisions.
  async function write(
    step: string,
    role: string[],
    args: string[],
    actor: string,
    observation: string[] = [],
  ) {
    const request = randomUUID();
    const change = [
      ...args,
      "--area",
      area,
      "--actor",
      actor,
      "--request-id",
      request,
    ];
    const preview = await call(`${step}-preview`, [
      ...change,
      ...observation,
      "--preview",
    ]);
    const binding = preview.data.request.binding;
    assert.equal(binding.workspace_id, qa.meta.workspace_id);
    assert.equal(binding.area_id, area);
    assert.equal(binding.actor_ref, actor);
    assert.equal(binding.request_id, request);
    assert.equal(binding.operation, args.slice(0, 2).join("."));
    const file = join(log, `${step}.json`);
    writeJson(file, {
      decision: "allow",
      evidence: {
        ...binding,
        authorization_ref: "fixture-decision",
        ...provenance(),
      },
    });
    const approved = [...change, "--evidence-file", file];
    if (step === "claim") {
      const before = await snapshot();
      await call(
        "invalid-explicit",
        [...drone, "--agent-role", "drone", ...approved],
        2,
      );
      await call("drone-denied", [...drone, ...approved], 6);
      assert.deepEqual(await snapshot(), before);
    }
    const { data } = await call(step, [...role, ...approved]);
    assert.equal(data.outcome, "confirmed");
    assert.equal(data.request_id, request);
    if (step === "claim") {
      assert.equal(data.result.holder_ref, holder);
      await verifyHolder(issue, data);
    }
    if (args[0] === "issue") {
      assert.equal(data.result.issue_id, issue.id);
      revision = data.result.issue_revision;
    }
    return data.result;
  }
  const match = () => ["--if-match", `${issue.id}=${revision}`];
  const { claim_id: claim } = await write(
    "claim",
    overlord,
    ["issue", "claim", issue.id, ...match(), "--holder", holder],
    "coordinator",
  );
  const body = `Checked the synthetic sample count. Sample ${randomUUID()}.`;
  const reportFile = join(log, "report.md");
  fs.writeFileSync(reportFile, body);
  const { artifact_id: artifact } = await write(
    "report",
    drone,
    [
      "artifact",
      "create",
      "--if-match",
      `${area}=${qa.fixture.revision}`,
      "--kind",
      "report",
      "--title",
      "Sample count",
      "--file",
      reportFile,
    ],
    "delegated-worker",
  );
  const reviewed = await call("review", [
    ...overlord,
    "artifact",
    "show",
    artifact,
    "--scope",
    `area:${area}`,
  ]);
  assert.equal(reviewed.data.artifact.body, body);
  const next = `Compare the totals for batch ${randomUUID()} against the reviewed count.`;
  for (const [kind, text] of [
    ["progress", "Collected the sample."],
    ["evidence", `Reviewed report ${artifact}. ${body}`],
    ["handoff", `${next} Reviewed report ${artifact}.`],
    ["progress", "Unrelated update."],
  ]) {
    const file = join(log, `${qa.index}-${kind}.md`);
    fs.writeFileSync(file, text);
    await write(
      `note-${qa.index}`,
      overlord,
      [
        "issue",
        "note",
        issue.id,
        ...match(),
        "--claim",
        claim,
        "--kind",
        kind,
        "--file",
        file,
      ],
      holder,
    );
  }
  // All synchronous fixture work for this holder has exited. The host
  // sessions are observers only and never hold this execution Claim.
  const released = await write(
    "release",
    overlord,
    [
      "issue",
      "release",
      issue.id,
      ...match(),
      "--claim",
      claim,
      "--holder",
      holder,
      "--reason",
      "Script complete",
      "--stop-evidence",
      "observed-script-stop",
    ],
    holder,
    [
      "--stop-source-ref",
      "fixture-runner",
      "--stopped-at",
      new Date().toISOString(),
    ],
  );
  assert.equal(released.former_claim_id, claim);
  assert.equal(released.former_holder_ref, holder);
  const shown = await call("released", ["issue", "show", issue.id]);
  assert.equal(shown.data.issue.status, "todo");
  assert.equal(shown.data.issue.revision, revision);
  assert.equal(shown.data.claim_id, undefined);
  return { next, artifact, revision, body };
}

async function cleanHead(dir: string) {
  const git = async (...args: string[]) =>
    (
      await qa.checked(
        `git-${args[0]}`,
        ["/usr/bin/git", "--no-optional-locks", ...args],
        dir,
      )
    ).trim();
  assert.equal(await git("status", "--porcelain", "--untracked-files=all"), "");
  return git("rev-parse", "HEAD");
}

async function inspect(issue: Product, scope: Product, assets: string) {
  const resume = phase === "resume";
  const actor = resume ? "replacement" : "coordinator";
  const role = resume ? "drone" : "overlord";
  const args = [
    "context",
    "resolve",
    "--policy-root",
    policy,
    "--asset-commit",
    assets,
    "--role",
    role,
    "--actor",
    actor,
    "--project",
    scope.project_id,
    "--issue",
    issue.id,
  ];
  const match = (result: Product) => {
    assert.equal(result.context.db_commit, scope.dolt_commit);
    assert.equal(result.context.policy_revision, scope.policy_revision);
    assert.equal(result.context.asset_commit, assets);
    assert.deepEqual(result.context.scope, {
      issue_id: issue.id,
      area_id: issue.area_id,
      project_id: scope.project_id,
    });
  };
  const found = await call("candidates", [...args, "--list-handoffs"]);
  match(found);
  assert.equal(found.data.claimed, false);
  assert.equal(found.data.ambiguous, false);
  assert.equal(found.data.omitted, 0);
  assert.deepEqual(found.data.artifacts, []);
  assert.equal(found.data.sections, undefined);
  const record = found.data.note;
  if (resume) {
    assert.equal(record.kind, "issue_update");
    assert.equal(record.revision, scope.dolt_commit);
    await call("missing-declaration", args, 7);
    const invocation = randomUUID();
    const file = join(log, "disclosure.json");
    writeJson(file, {
      version: 1,
      handoff: {
        version: 1,
        workspace_id: scope.workspace_id,
        area_id: issue.area_id,
        issue_id: issue.id,
        actor_ref: actor,
        invocation_id: invocation,
        db_commit: scope.dolt_commit,
        operations: ["read_handoff_body"],
        record,
        ...provenance(),
      },
    });
    args.push("--invocation-id", invocation, "--evidence-file", file);
  } else assert.equal(record, null);
  const result = await call("context", args);
  match(result);
  const section = (key: string) =>
    result.data.sections.find((item: Product) => item.section === key)?.content;
  assert.equal(section("identity").role.id, resume ? "Drone" : "Overlord");
  assert.equal(section("identity").role.revision, scope.policy_revision);
  assert.deepEqual(section("directives"), []);
  assert.equal(section("project").id, scope.project_id);
  assert.equal(section("issue").record.id, issue.id);
  assert.equal(section("issue").record.revision, issue.revision);
  assert.equal(section("issue").claimed, false);
  const handoff = section("handoff");
  if (resume) {
    assert.equal(handoff.source_kind, record.kind);
    assert.equal(handoff.id, record.id);
    assert.equal(handoff.revision, record.revision);
    const batch = uuid(handoff.body.match(/batch ([a-f0-9-]+)/)?.[1]);
    for (const step of ["candidates", "missing-declaration"])
      checkedOutput(log, step, [batch]);
  } else assert.equal(handoff, undefined);
  return {
    workspace_id: scope.workspace_id,
    ...result.context.scope,
    revision: issue.revision,
    db_commit: scope.dolt_commit,
    claimed: false,
    role,
    actor,
    handoff: handoff?.body,
  };
}

async function run() {
  if (phase === "start") await start();
  assert.equal(qa.meta.phase, "running");
  assert.equal(qa.meta.work, "handoff");
  assert.equal(qa.meta.source_sha, tools.hive_source_sha);
  assert.deepEqual(qa.meta.binary_sha256, {
    hive: tools.hive_sha256,
    dolt: tools.dolt_sha256,
  });
  qa.validatePaths();
  await qa.verifyScope(qa.reader());
  const scope = (
    await call("scope", [
      "config",
      "show",
      "--scope",
      "work-root",
      "--verify-runtime",
    ])
  ).data;
  assert.equal(await cleanHead(policy), scope.policy_revision);
  const assets = await cleanHead(join(qa.workspace, "assets"));
  const ready = await call("ready", ["issue", "ready"]);
  assert.equal(ready.data.items.length, 1);
  const issueId = uuid(ready.data.items[0].id);
  if (selected) assert.equal(issueId, selected);
  const shown = await call("assigned", ["issue", "show", issueId]);
  const issue = shown.data.issue;
  assert.equal(issue.id, issueId);
  assert.equal(issue.area_id, scope.area_id);
  assert.equal(issue.title, "QA sample issue");
  assert.equal(issue.status, "todo");
  assert.equal(shown.data.claim_id, undefined);
  assert.equal(shown.context.db_commit, scope.dolt_commit);
  if (phase === "record") {
    assert.deepEqual(shown.data.updates, { items: [], truncated: false });
    return record(issue);
  }
  if (phase === "verify") return verify(issue);
  const before = await snapshot();
  assert.equal(before.committed.dolt_commit, scope.dolt_commit);
  const brief = await inspect(issue, scope, assets);
  assert.deepEqual(await snapshot(), before);
  return { brief, before };
}

try {
  const result = await run();
  writeJson(join(log, "result.json"), { host: "unverified", ...result });
  console.log(
    JSON.stringify(
      {
        host: "unverified",
        ...("brief" in result ? { brief: result.brief } : { phase }),
      },
      null,
      2,
    ),
  );
} catch (error) {
  writeJson(join(log, "failure.json"), { phase, exit: 1 });
  throw error;
} finally {
  unlock();
}

// This checks the actual Hive processes. It cannot tell who invoked the bridge.
async function verify(issue: Product) {
  const root = qa.evidence ?? assert.fail();
  const logs = (command: string) =>
    names(root)
      .filter((name) => name.endsWith(`-${command}`))
      .map((name) => join(root, name));
  function phaseLog(command: string) {
    const paths = logs(command);
    assert.equal(paths.length, 1, `Expected one ${command} phase`);
    return paths[0];
  }
  const result = (command: string) => join(phaseLog(command), "result.json");
  const start = readJson(result("start")).brief;
  const { artifact, next, revision, body } = readJson(result("record"));
  const { brief, before } = readJson(result("resume"));
  const hidden = [
    uuid(next.match(/batch ([a-f0-9-]+)/)?.[1]),
    uuid(body.match(/Sample ([a-f0-9-]+)/)?.[1]),
  ];
  for (const step of ["ready", "assigned", "candidates", "missing-declaration"])
    checkedOutput(phaseLog("resume"), step, hidden);
  assert.equal(brief.handoff, `${next} Reviewed report ${artifact}.`);
  assert.equal(issue.revision, revision);
  assert.equal(brief.revision, revision);
  assert.notEqual(start.db_commit, brief.db_commit);
  const calls = logs("hive")
    .map((dir) => checkedOutput(dir, "agent-hive", hidden))
    .sort((a, b) => Number(a.written - b.written));
  assert.equal(calls.length, 3);
  requireOrder(
    written(result("start")),
    calls[0].written,
    written(result("record")),
    written(result("resume")),
    calls[1].written,
    calls[2].written,
  );
  function observed(role: string[], args: string[], exit: number) {
    const expected = [
      qa.hive,
      "--json",
      ...role,
      "--work-root",
      qa.work,
      "--workspace",
      qa.workspace,
      ...args,
      ...qa.target(),
    ].map(String);
    const call = calls.shift() ?? assert.fail("Missing agent observation.");
    assert.equal(call.command.cwd, qa.work);
    assert.ok(
      equal(call.command.argv, expected),
      "Incorrect agent command or order.",
    );
    assert.equal(call.exit, `${exit}\n`);
    assert.equal(call.out.ok, exit === 0);
    assert.equal(call.out.command, args.slice(0, 2).join(" "));
    return call;
  }
  for (const [role, context] of [
    [overlord, start],
    [drone, brief],
  ] as const) {
    const { out } = observed(role, ["issue", "show", issue.id], 0);
    assert.equal(out.context.workspace_id, qa.meta.workspace_id);
    assert.equal(out.context.db_commit, context.db_commit);
    assert.equal(out.data.issue.id, issue.id);
    assert.equal(out.data.issue.area_id, context.area_id);
    assert.equal(out.data.issue.revision, context.revision);
    assert.equal(out.data.claim_id, undefined);
  }
  const denied = observed(
    drone,
    ["artifact", "show", artifact, "--scope", `project:${brief.project_id}`],
    6,
  );
  assert.equal(denied.out.context.workspace_id, brief.workspace_id);
  assert.equal(denied.out.context.db_commit, brief.db_commit);
  assert.equal(denied.out.error.code, "UNAUTHORIZED");
  assert.ok(!("data" in denied.out));
  assert.deepEqual(await snapshot(), before);
  return {
    verified: [
      "Overlord marker on initial read",
      "default Drone marker on subsequent read",
      "wrong scope refused last",
      "no batch or sample disclosed in protected outputs",
      "unchanged fixture",
    ],
  };
}
