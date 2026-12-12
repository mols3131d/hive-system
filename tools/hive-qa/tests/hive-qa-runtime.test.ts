import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tool = join(import.meta.dirname, "..");
const env = { ...process.env };
delete env.NODE_OPTIONS;

const inspect = (code: string) => [
  "--import",
  `data:text/javascript,${encodeURIComponent(code)}`,
];

for (const cli of ["hive-qa.ts", "hive-wsl-qa.ts"]) {
  test(`${cli} describes setup before loading the backend`, (t) => {
    const base = fs.mkdtempSync(join(tmpdir(), "hive-qa-runtime-"));
    t.after(() => fs.rmSync(base, { recursive: true }));
    fs.mkdirSync(join(base, "src/platform"), { recursive: true });
    fs.copyFileSync(join(tool, cli), join(base, cli));
    fs.copyFileSync(
      join(tool, "src/platform/runtime.ts"),
      join(base, "src/platform/runtime.ts"),
    );
    const result = spawnSync(
      process.execPath,
      ["--no-experimental-ffi", join(base, cli), "--help"],
      { encoding: "utf8", env },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /Usage: node/);
    assert.match(result.stdout, /26\.1\.0/);
    assert.match(result.stdout, /--experimental-ffi/);
    assert.match(result.stdout, /Ubuntu WSL2/);
  });

  const diagnostics = [
    {
      label: "FFI disabled",
      args: ["--no-experimental-ffi"],
      match: /node:ffi is disabled.*--experimental-ffi.*--no-experimental-ffi/,
    },
    {
      label: "old Node version",
      args: inspect(
        "Object.defineProperty(process.versions,'node',{value:'26.0.0'})",
      ),
      match: /Use Node\.js 26\.1\.0 or newer \(found v26\.0\.0\)/,
    },
    {
      label: "unsupported architecture",
      args: inspect("Object.defineProperty(process,'arch',{value:'ia32'})"),
      match: /Use 64-bit Ubuntu WSL2/,
    },
    {
      label: "Node built without FFI",
      args: inspect(
        "Object.defineProperty(process,'config',{value:{variables:{node_use_ffi:false}}})",
      ),
      match: /Use a Node\.js build with node:ffi support.*--experimental-ffi/,
    },
  ];
  if (process.versions.node === "26.1.0") {
    diagnostics.push({
      label: "minimum Node without the FFI flag",
      args: [],
      match: /node:ffi is disabled.*--experimental-ffi/,
    });
  }
  for (const { label, args, match } of diagnostics) {
    test(`${cli} reports ${label} before touching the workspaces root`, (t) => {
      const base = fs.mkdtempSync(join(tmpdir(), "hive-qa-diagnostic-"));
      t.after(() => fs.rmSync(base, { recursive: true }));
      const command =
        cli === "hive-qa.ts" ? ["run"] : ["--sandbox", "probe", "run"];
      const result = spawnSync(
        process.execPath,
        [...args, join(tool, cli), "--workspaces-root", base, ...command],
        {
          encoding: "utf8",
          env,
        },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, match);
      assert.equal(result.stderr.trim().split("\n").length, 1);
      assert.deepEqual(fs.readdirSync(base), []);
    });
  }
}

test("named diagnostics retain only bounded event fields and original stderr line numbers", async () => {
  const { diagnosticSummary } = await import("../src/platform/diagnostics.ts");
  const base = {
    version: 1,
    event: "hive.diagnostic",
    invocation_id: "0123456789abcdef",
    role: "drone",
    stage: "operation",
    outcome: "success",
    elapsed_us: 0,
    response_written: true,
  };
  const entry = (fields: object) => JSON.stringify({ ...base, ...fields });
  const stderr = Buffer.from(
    [
      "ordinary canary",
      entry({ detail: "canary" }),
      entry({ stage: "canary" }),
      entry({ version: 2 }),
      entry({ role: "canary" }),
      entry({ invocation_id: "canary" }),
      entry({ elapsed_us: -1 }),
      entry({ response_written: "true" }),
      entry({ outcome: "failure", error_code: "canary" }),
      entry({ outcome: "failure", error_code: "UNKNOWN_WRITE_OUTCOME" }),
      entry({ outcome: "uncertain", error_code: "UNAUTHORIZED" }),
      entry({ error_code: "INVALID_CONFIG" }),
      entry({ padding: "a".repeat(4096) }),
      "{",
    ].join("\n"),
  );
  const original = Buffer.from(stderr);
  const summary = diagnosticSummary(stderr);
  assert.deepEqual(stderr, original);
  assert.equal(summary.events.length, 1);
  assert.equal(summary.events[0].line, 2);
  assert.doesNotMatch(JSON.stringify(summary), /canary/);
  for (const fields of [
    {
      stage: "parse",
      role: undefined,
      outcome: "failure",
      error_code: "INVALID_ARGUMENT",
    },
    {
      stage: "commit",
      outcome: "uncertain",
      error_code: "COMMIT_UNCERTAIN",
      response_written: false,
    },
  ]) {
    const event = diagnosticSummary(Buffer.from(`${entry(fields)}\n`))
      .events[0];
    assert.equal(event.outcome, fields.outcome);
    assert.equal(event.error_code, fields.error_code);
    assert.equal(event.response_written, fields.response_written ?? true);
  }
  const line = entry({});
  const count = (s: string) => diagnosticSummary(Buffer.from(s)).events.length;
  assert.equal(count(line), 0);
  assert.equal(count(`${line.padEnd(4095)}\n`), 1);
  assert.equal(count(`${line.padEnd(4096)}\n`), 0);
  assert.deepEqual(diagnosticSummary(Buffer.from(`${line}\n`.repeat(2))), {
    events: [],
    ambiguous: true,
  });
});

test("only the opted-in manual Hive process receives diagnostics", async () => {
  const { manualHive } = await import("../src/sandbox/manual-hive.ts");
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const reader = { HIVE_DOLT_USER: "fixture" };
  const raw: [number, Buffer, Buffer] = [
    6,
    Buffer.from("{}"),
    Buffer.from("ordinary stderr"),
  ];
  const fixture: Parameters<typeof manualHive>[0] = {
    root: "/qa",
    work: "/qa/work",
    workspace: "/qa/ws",
    hive: "/qa/bin/hive",
    reader: () => reader,
    target: () => [],
    verifyScope: async (env) => {
      assert.deepEqual(env, { HIVE_DOLT_USER: "fixture" });
    },
    invoke: async (_name, _args, _cwd, env) => {
      envs.push(env);
      return raw;
    },
  };
  for (const mode of [false, true, false])
    assert.equal(
      await manualHive(fixture, "queen", ["artifact", "list"], mode),
      raw,
    );
  assert.deepEqual(envs, [
    reader,
    { ...reader, HIVE_DIAGNOSTICS: "1" },
    reader,
  ]);
});

test("handoff proof rejects body fragments in both streams and ambiguous order", async (t) => {
  const { checkedOutput, requireOrder } = await import("./handoff-evidence.ts");
  const dir = fs.mkdtempSync(join(tmpdir(), "handoff-evidence-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const write = (suffix: string, body: string) =>
    fs.writeFileSync(join(dir, `01-probe.${suffix}`), body);
  const check = () =>
    checkedOutput(dir, "probe", ["batch-canary", "sample-canary"]);
  write("command.json", "{}");
  write("exit", "6\n");
  write("stderr", "");
  write(
    "stdout",
    JSON.stringify({ error: { code: "UNAUTHORIZED", message: "denied" } }),
  );
  assert.equal(check().exit, "6\n");
  write("stderr", "sample-canary");
  assert.throws(check, /Unexpected body disclosure/);
  write("stderr", "");
  write(
    "stdout",
    JSON.stringify({
      error: { code: "UNAUTHORIZED", message: "denied batch-canary" },
    }),
  );
  assert.throws(check, /Unexpected body disclosure/);
  requireOrder(1n, 2n, 3n);
  assert.throws(() => requireOrder(1n, 3n, 2n), /order/);
  assert.throws(() => requireOrder(1n, 2n, 2n), /order/);
});
