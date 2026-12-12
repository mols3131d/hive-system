import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { canonical, names, readJson } from "../src/platform/files.ts";

// The named sandbox serializes calls under its lock. Directory names have
// random suffixes within one second. Require strict order on the original
// ext4 evidence instead of inferring it from those suffixes.
export const written = (path: string) =>
  fs.statSync(canonical(path), { bigint: true }).mtimeNs;

export function requireOrder(...times: bigint[]) {
  for (let i = 1; i < times.length; i++)
    assert.ok(
      times[i - 1] < times[i],
      "Unverified or incorrect handoff call order.",
    );
}

export function checkedOutput(dir: string, step: string, hidden: string[]) {
  const suffix = `-${step}.command.json`;
  const files = names(dir).filter((name) => name.endsWith(suffix));
  assert.equal(files.length, 1, `Expected one ${step} capture.`);
  const command = join(dir, files[0]);
  const prefix = command.slice(0, -"command.json".length);
  const raw = (name: string) =>
    fs.readFileSync(canonical(`${prefix}${name}`), "utf8");
  const stdout = raw("stdout");
  const stderr = raw("stderr");
  const out = JSON.parse(stdout);
  const decoded = JSON.stringify(out);
  for (const token of hidden)
    assert.ok(
      !stdout.includes(token) &&
        !decoded.includes(token) &&
        !stderr.includes(token),
      `Unexpected body disclosure in ${step} output.`,
    );
  return {
    command: readJson(command),
    written: written(`${prefix}exit`),
    exit: raw("exit"),
    out,
  };
}
