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
