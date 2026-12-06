import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { platform } from "../../scripts/hive_qa/sandbox.ts";

const root = join(import.meta.dirname, "../..");
const cli = join(root, "scripts/hive-qa.ts");
export const read = (path: string) => fs.readFileSync(path, "utf8");
export const json = (path: string) => JSON.parse(read(path));
export const runKey = (text: string) =>
  /^Run (qa-[a-f0-9]{20})/m.exec(text)?.[1] ?? assert.fail(text);

function inject(code: string): string {
  const library = pathToFileURL(join(root, "scripts/hive_qa/")).href;
  const prelude = `import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { io, removeTag } from '${library}linux.ts';
import { tree } from '${library}directory.ts';
import { Store } from '${library}store.ts';
import { Cases } from '${library}cases.ts';
import { ProductFailure } from '${library}fixture.ts';
import { caseExecution } from '${library}runner.ts';
import { setTimeout as delay } from 'node:timers/promises';
`;
  return `data:text/javascript,${encodeURIComponent(prelude + code)}`;
}

export function makeHarness(label: string) {
  const { values } = parseArgs({
    options: { base: { type: "string" }, config: { type: "string" } },
  });
  const base =
    values.base ?? assert.fail("Pass --base for a fresh WSL fixture.");
  const config =
    values.config ?? assert.fail("Pass --config for a fresh WSL fixture.");
  platform(base);
  process.umask(0o077);
  const proof = join(base, label);
  fs.mkdirSync(proof, { mode: 0o700 });
  function argv(args: string[], code?: string, selectedBase: string = base) {
    return [
      "--experimental-ffi",
      "--disable-warning=ExperimentalWarning",
      ...(code ? ["--import", inject(code)] : []),
      cli,
      "--workspaces-root",
      selectedBase,
      "--config",
      config,
      ...args,
    ];
  }
  function log(label: string, command: string[]) {
    const prefix = join(proof, label);
    fs.writeFileSync(
      `${prefix}.argv.json`,
      JSON.stringify([process.execPath, ...command]),
    );
    return {
      prefix,
      output: fs.openSync(`${prefix}.stdout`, "wx"),
      error: fs.openSync(`${prefix}.stderr`, "wx"),
    };
  }
  function record(
    prefix: string,
    status: number | null,
    expected: number,
  ): string {
    fs.writeFileSync(`${prefix}.exit`, `${status}\n`);
    const stdout = read(`${prefix}.stdout`);
    assert.equal(
      status,
      expected,
      `${basename(prefix)}\n${stdout}\n${read(`${prefix}.stderr`)}`,
    );
    console.log(`${basename(prefix)} PASS`);
    return stdout;
  }
  function invoke(
    label: string,
    args: string[],
    options: {
      expected?: number;
      hook?: string;
      base?: string;
      stdin?: number | "ignore";
    } = {},
  ) {
    const command = argv(args, options.hook, options.base);
    const { prefix, output, error } = log(label, command);
    try {
      const child = spawnSync(process.execPath, command, {
        stdio: [options.stdin ?? "ignore", output, error],
        timeout: 180_000,
      });
      if (child.error) throw child.error;
      return record(prefix, child.status, options.expected ?? 0);
    } finally {
      fs.closeSync(output);
      fs.closeSync(error);
    }
  }
  function background(
    label: string,
    args: string[],
    hook: string,
    selectedBase = base,
  ) {
    const command = argv(args, hook, selectedBase);
    const { prefix, output, error } = log(label, command);
    try {
      const child: ChildProcess = spawn(process.execPath, command, {
        stdio: ["ignore", output, error],
      });
      const done = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return {
        child,
        output: `${prefix}.stdout`,
        async wait(expected = 0) {
          const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
          try {
            return record(prefix, await done, expected);
          } finally {
            clearTimeout(timer);
          }
        },
      };
    } finally {
      fs.closeSync(output);
      fs.closeSync(error);
    }
  }
  const folder = (run: string, selectedBase = base) =>
    join(selectedBase, "hive-qa-results/runs", run);
  return { base, config, proof, invoke, background, folder };
}
