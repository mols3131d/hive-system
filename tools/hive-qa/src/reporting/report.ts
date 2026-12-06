import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Report } from "../results/read-run.ts";

const nameCase = (row: { case: string; variant: string }) =>
  `${row.case}:${row.variant}`;

const json = (value: unknown) => JSON.stringify(value, null, 2);
const timeline = (time: number) =>
  `${new Date(time * 1000).toISOString().slice(0, 16).replace("T", " ")}Z`;
const link = (run: string) => `[${run}](../${run}/manifest.json)`;
const totals = (cases: { verdict: string }[]) =>
  cases.reduce<Record<string, number>>((counts, row) => {
    counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
    return counts;
  }, Object.create(null));
const attempts = (report: Report) =>
  report.cases.reduce((total, item) => total + item.attempts, 0);

function wrap(text: string, indentation = ""): string[] {
  const wrapped: string[] = [];
  const indent = text.match(/^\s*/)?.[0] ?? "";
  let line = indent;
  for (let word of text.trim().split(/\s+/)) {
    if (line.trim() && line.length + word.length + 1 > 78) {
      wrapped.push(line);
      line = indentation;
    }
    while (line.length + word.length > 78) {
      const available = 78 - line.length;
      wrapped.push(line + word.slice(0, available));
      word = word.slice(available);
      line = indentation;
    }
    line += `${line.trim() ? " " : ""}${word}`;
  }
  if (line.trim()) wrapped.push(line);
  return wrapped;
}

export function reportSummary(value: Report, detail?: string): string {
  const { manifest, cases } = value;
  const lines = [
    `# ${manifest.run}`,
    "",
    `${manifest.suite ?? "Selected cases"} · ${value.state} · ${timeline(value.finished ?? manifest.started)}`,
    `Hive ${manifest.tools.hive_source_sha?.slice(0, 12) ?? "unverified"} · ${manifest.inputs.fixture}`,
    `Plan ${cases.length} · Attempts ${attempts(value)}`,
    "",
    Object.entries(totals(cases))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${kind} ${count}`)
      .join(" · "),
    "",
  ];
  if (value.reason) lines.push(...wrap(value.reason), "");
  if (value.origin) lines.push(`Original run ${link(value.origin.run)}`, "");
  for (const child of value.follow_ups) lines.push(`Follow-up ${link(child)}`);
  if (value.follow_ups.length) lines.push("");
  for (const row of cases) {
    const name = nameCase(row);
    if (detail && detail !== row.case && detail !== name) continue;
    lines.push(
      ...wrap(`- ${row.verdict} · ${name} · ${row.reason}`, "  "),
      `  Attempts ${row.attempts}.`,
    );
    const previous = value.origin?.cases.find(
      (item) => nameCase(item) === name,
    );
    if (previous)
      lines.push(
        ...wrap(
          `  Original verdict ${previous.verdict} · ${previous.reason}`,
          "  ",
        ),
      );
    lines.push(...wrap(`  Inspect with report --case ${name}.`, "  "));
    for (const attempt of detail
      ? row.attempt_history
      : row.attempt_history.slice(0, -1)) {
      lines.push(
        ...wrap(
          `  Attempt ${attempt.number} · ${attempt.verdict} · ${attempt.reason}`,
          "  ",
        ),
      );
      if (!detail) continue;
      for (const step of attempt.steps) {
        lines.push(
          ...wrap(
            `  - ${basename(step.path)} · exit ${step.exit.process_exit}`,
            "    ",
          ),
        );
        for (const item of step.evidence) {
          const name = basename(item.path);
          if (["present", "partial"].includes(item.state)) {
            lines.push(
              `    - ${item.state} · [${name}](<${join(value.path, item.path)}>)`,
            );
          } else
            lines.push(
              ...wrap(`    - ${item.state} · ${name} · ${item.id}`, "      "),
            );
        }
        for (const path of step.partial_files)
          lines.push(...wrap(`    - partial · ${path}`, "      "));
      }
    }
  }
  for (const file of value.reconciliation)
    lines.push("", ...wrap(`Reconciliation record: ${file}`, "  "));
  return lines.join("\n");
}

export interface ReportsOptions {
  compare?: [string, string];
  run?: string;
  detail?: string;
  json?: boolean;
  suite?: string;
  hiveSha?: string;
  hiveHash?: string;
  fixture?: string;
  since?: number;
}

export type ReportInput =
  | { kind: "compare"; left: Report; right: Report }
  | { kind: "run"; report: Report; capacity?: unknown }
  | { kind: "history"; reports: Report[]; capacity?: unknown };

export function reports(args: ReportsOptions, input: ReportInput): string[] {
  if (input.kind === "compare") {
    const { left, right } = input;
    const a = left.manifest;
    const b = right.manifest;
    const differences = (
      ["inputs", "seed", "catalog_sha256", "synthetic_writes"] as const
    ).filter((key) => !isDeepStrictEqual(a[key], b[key]));
    const common = new Map(left.cases.map((row) => [nameCase(row), row]));
    const cases = right.cases.flatMap((row) => {
      const first = common.get(nameCase(row));
      return first
        ? [
            {
              case: row.case,
              variant: row.variant,
              left: first.verdict,
              right: row.verdict,
              left_attempts: first.attempts,
              right_attempts: row.attempts,
            },
          ]
        : [];
    });
    return [
      json({
        comparable: !differences.length && !!cases.length,
        differences,
        left_hive: a.tools,
        right_hive: b.tools,
        cases,
      }),
    ];
  }
  if (input.kind === "run")
    return [
      args.json
        ? json({ ...input.report, capacity: input.capacity })
        : reportSummary(input.report, args.detail),
    ];
  const history = [];
  for (const result of input.reports) {
    const run = result.manifest.run;
    const plan = result.manifest;
    if (
      (args.suite && args.suite !== plan.suite) ||
      (args.hiveSha && args.hiveSha !== plan.tools.hive_source_sha) ||
      (args.hiveHash && args.hiveHash !== plan.tools.hive_sha256) ||
      (args.fixture && args.fixture !== plan.inputs.fixture) ||
      (args.since !== undefined && args.since > plan.started) ||
      (args.detail &&
        !plan.cases.some(
          (item) => args.detail === item.case || args.detail === nameCase(item),
        ))
    )
      continue;
    history.push({
      run,
      suite: plan.suite,
      started: plan.started,
      finished: result.finished ?? null,
      state: result.state,
      attempts: attempts(result),
      prior_failures: result.cases
        .flatMap((row) => row.attempt_history.slice(0, -1))
        .filter((attempt) => attempt.verdict === "failed").length,
      origin: result.origin,
      follow_ups: result.follow_ups,
      counts: totals(result.cases),
    });
  }
  history.sort((a, b) => b.started - a.started);
  if (args.json) return [json({ history, capacity: input.capacity })];
  const lines: string[] = [];
  for (const row of history) {
    const attention = Object.entries(row.counts).reduce(
      (n, [verdict, count]) =>
        n + (["passed", "skipped"].includes(verdict) ? 0 : count),
      0,
    );
    lines.push(
      `${row.run}  ${timeline(row.finished ?? row.started)}  ${row.state}  attention ${attention}`,
    );
    lines.push(`  ${row.suite ?? "Selected cases"} · use report ${row.run}`);
    lines.push(
      `  Attempts ${row.attempts} · Earlier failed attempts ${row.prior_failures}`,
    );
    if (row.origin) {
      lines.push(`  From ${link(row.origin.run)}`);
      lines.push(
        `  Original failed cases ${row.origin.cases.filter((item) => item.verdict === "failed").length}`,
      );
    }
    for (const child of row.follow_ups)
      lines.push(`  Follow-up ${link(child)}`);
  }
  return lines;
}
