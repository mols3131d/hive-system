import assert from "node:assert/strict";
import test from "node:test";
import type { Report } from "../results/read-run.ts";
import { reports } from "./report.ts";

function run(name: string): Report {
  return {
    manifest: {
      schema: 1,
      run: name,
      suite: "smoke",
      cases: [],
      slots: {},
      persistent: [],
      inputs: { fixture: "synthetic_scope_v1" },
      tools: {},
      started: 1,
      owner: { boot: "fixture", pid: 1, ticks: 1, namespace: "fixture" },
      policy: {
        schema: 1,
        config_path: "/qa/config.toml",
        config_sha256: "fixture",
        capacity_bytes: 1048576,
        deletion_budget: 6144,
        private_raw_seconds: 1,
        shareable_copy_seconds: 2,
      },
    },
    path: `/qa/runs/${name}`,
    state: "completed",
    cases: [],
    origin: null,
    follow_ups: [],
    bindings: {},
    released: true,
    reconciliation: [],
  };
}

test("summary and history preserve attempts, original failures, and evidence states", () => {
  const value = run("qa-follow-up");
  value.origin = {
    run: "qa-first",
    cases: [
      {
        case: "scope",
        variant: "a",
        verdict: "failed",
        reason: "first failure",
        attempts: 1,
      },
    ],
  };
  const step = {
    path: "cases/scope/a/attempt-0002/steps/001-read",
    exit: { process_exit: "unobserved" },
    partial_files: [],
    evidence: ["expired", "missing", "partial"].map((state) => ({
      state,
      path: `cases/scope/${state}.stdout`,
      id: state,
      grade: "private_raw",
      length: 1,
      sha256: "fixture",
      published: 1,
      expires: 2,
    })),
  };
  value.cases = [
    {
      case: "scope",
      variant: "a",
      verdict: "passed",
      reason: "resolved",
      attempts: 2,
      steps: [step],
      attempt_history: [
        {
          number: 1,
          started: 1,
          verdict: "failed",
          reason: "earlier attempt",
          steps: [],
        },
        {
          number: 2,
          started: 2,
          verdict: "passed",
          reason: "resolved",
          steps: [step],
        },
      ],
    },
  ];
  const [summary] = reports(
    { detail: "scope" },
    { kind: "run", report: value },
  );
  assert.match(summary, /Plan 1 · Attempts 2/);
  assert.match(summary, /Original run \[qa-first\]/);
  assert.match(summary, /Original verdict failed/);
  assert.match(summary, /Attempt 1 · failed/);
  assert.match(summary, /exit unobserved/);
  assert.match(summary, /expired · expired.stdout/);
  assert.match(summary, /missing · missing.stdout/);
  assert.match(summary, /partial · \[partial.stdout\]/);
  assert.match(
    reports({}, { kind: "history", reports: [value] }).join("\n"),
    /Earlier failed attempts 1/,
  );
  assert.deepEqual(
    JSON.parse(reports({ json: true }, { kind: "run", report: value })[0]),
    value,
  );
});

test("comparison retains separate attempt counts and only matches shared cases", () => {
  const left = run("qa-left");
  const right = run("qa-right");
  const row = {
    case: "scope",
    variant: "a",
    verdict: "failed",
    reason: "failed",
    attempts: 1,
    steps: [],
    attempt_history: [],
  };
  left.cases.push(row);
  right.cases.push(
    { ...row, verdict: "passed", attempts: 2 },
    { ...row, case: "other" },
  );
  const [output] = reports({}, { kind: "compare", left, right });
  const comparison = JSON.parse(output);
  assert.equal(comparison.comparable, true);
  assert.deepEqual(comparison.cases, [
    {
      case: "scope",
      variant: "a",
      left: "failed",
      right: "passed",
      left_attempts: 1,
      right_attempts: 2,
    },
  ]);
});
