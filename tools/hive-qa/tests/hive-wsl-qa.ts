import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { info } from "../src/platform/files.ts";
import { config } from "../src/results/store.ts";
import { platform } from "../src/sandbox/sandbox.ts";

const { values } = parseArgs({
  options: { base: { type: "string" }, config: { type: "string" } },
});
const base = values.base ?? assert.fail("Pass --base for a fresh WSL fixture.");
const configPath =
  values.config ?? assert.fail("Pass --config for a fresh WSL fixture.");
platform(base);
process.umask(0o077);
const cli = join(import.meta.dirname, "../hive-wsl-qa.ts");
const proof = join(base, "manual-acceptance");
const sandboxes = join(base, "hive-qa-sandboxes");
fs.mkdirSync(proof, { mode: 0o700 });
const [, tools] = config(configPath, true);
assert.ok(tools.hive && tools.dolt && tools.hive_source_sha);
const install = [
  "--source-sha",
  tools.hive_source_sha,
  "--hive-bin",
  resolve(dirname(configPath), tools.hive),
  "--dolt-bin",
  resolve(dirname(configPath), tools.dolt),
];

function invoke(label: string, sandbox: string, args: string[], expected = 0) {
  const command = [
    "--experimental-ffi",
    "--disable-warning=ExperimentalWarning",
    cli,
    "--workspaces-root",
    base,
    "--sandbox",
    sandbox,
    ...args,
  ];
  const child = spawnSync(process.execPath, command, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  fs.writeFileSync(
    join(proof, `${label}.argv.json`),
    JSON.stringify([process.execPath, ...command]),
  );
  fs.writeFileSync(join(proof, `${label}.stdout`), child.stdout ?? "");
  fs.writeFileSync(join(proof, `${label}.stderr`), child.stderr ?? "");
  fs.writeFileSync(join(proof, `${label}.exit`), `${child.status}\n`);
  if (child.error) throw child.error;
  assert.equal(child.status, expected, child.stderr);
  console.log(`${label} PASS`);
  return expected === 0 || expected === 6
    ? JSON.parse(child.stdout)
    : child.stderr;
}

const first = invoke("alpha-start", "alpha", ["run", ...install]);
let stopAlpha = true;
let stopBeta = false;
try {
  const second = invoke("beta-start", "beta", ["run", ...install]);
  stopBeta = true;
  assert.notEqual(first.workspace_id, second.workspace_id);
  assert.notEqual(first.port, second.port);
  assert.ok(
    first.work_root.endsWith("/alpha/workspaces/sample") &&
      second.work_root.endsWith("/beta/workspaces/sample"),
  );
  assert.equal(
    invoke("alpha-status", "alpha", ["status"]).workspace_id,
    first.workspace_id,
  );
  assert.equal(
    invoke("beta-status", "beta", ["status"]).workspace_id,
    second.workspace_id,
  );
  assert.equal(
    invoke(
      "queen-area-refused",
      "alpha",
      ["hive", "--role", "queen", "area", "show", first.area_id],
      6,
    ).error.code,
    "UNAUTHORIZED",
  );
  assert.ok(
    invoke("queen-artifact-list", "alpha", [
      "hive",
      "--role",
      "queen",
      "artifact",
      "list",
    ]).ok,
  );
  assert.ok(
    invoke("overlord-project-read", "beta", [
      "hive",
      "--role",
      "overlord",
      "project",
      "show",
      second.project_id,
    ]).ok,
  );
  for (const sandbox of ["port-conflict", "invalid-env"])
    fs.mkdirSync(join(sandboxes, sandbox), { mode: 0o700 });
  fs.writeFileSync(
    join(sandboxes, "port-conflict/.env"),
    `HIVE_QA_PORT=${second.port}\n`,
  );
  assert.match(
    invoke("occupied-port-refused", "port-conflict", ["run", ...install], 1),
    /EADDRINUSE/,
  );
  fs.writeFileSync(
    join(sandboxes, "invalid-env/.env"),
    "XDG_CONFIG_HOME=/tmp/rejected\n",
  );
  assert.match(
    invoke("unsupported-env-refused", "invalid-env", ["run", ...install], 1),
    /literal/,
  );
  assert.match(
    invoke("unsafe-slug-refused", "../alpha", ["status"], 1),
    /slug/,
  );
  assert.equal(
    invoke("alpha-stop", "alpha", ["stop"]).process_exit,
    "pidfd_verified",
  );
  stopAlpha = false;
  assert.equal(invoke("alpha-clean", "alpha", ["clean"]).state, "cleaned");
  assert.ok(info(join(sandboxes, "alpha/evidence")) && !info(first.work_root));
  assert.equal(
    invoke("beta-after-alpha-clean", "beta", ["status"]).workspace_id,
    second.workspace_id,
  );
  const restarted = invoke("alpha-repeat", "alpha", ["run", ...install]);
  stopAlpha = true;
  assert.notEqual(restarted.workspace_id, first.workspace_id);
  assert.equal(
    invoke("alpha-repeat-stop", "alpha", ["stop"]).process_exit,
    "pidfd_verified",
  );
  stopAlpha = false;
} finally {
  try {
    if (stopAlpha) invoke("alpha-finally-stop", "alpha", ["stop"]);
  } finally {
    if (stopBeta) invoke("beta-stop", "beta", ["stop"]);
  }
}
console.log("Named WSL QA sandbox contracts passed.");
