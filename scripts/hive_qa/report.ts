import fs from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  nameCase,
  type Report,
  readRun,
  reproductionLinks,
  runDir,
} from "./runs.ts";
import {
  digest,
  type Evidence,
  encode,
  equal,
  hash,
  identifier,
  info,
  key,
  names,
  now,
  privateDir,
  publish,
  QAError,
  readJson,
  type Store,
  within,
} from "./store.ts";

export const display = (value: unknown) =>
  console.log(JSON.stringify(value, null, 2));
const timeline = (time: number) =>
  `${new Date(time * 1000).toISOString().slice(0, 16).replace("T", " ")}Z`;
const link = (run: string) => `[${identifier(run)}](../${run}/manifest.json)`;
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
              `    - ${item.state} · [${name}](<${within(value.path, item.path)}>)`,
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
  since?: string;
}

export function reports(args: ReportsOptions, store: Store): void {
  if (args.compare) {
    const [left, right] = args.compare.map((run) => readRun(store, run));
    const a = left.manifest;
    const b = right.manifest;
    const differences = (
      ["inputs", "seed", "catalog_sha256", "synthetic_writes"] as const
    ).filter((key) => !equal(a[key], b[key]));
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
    display({
      comparable: !differences.length && !!cases.length,
      differences,
      left_hive: a.tools,
      right_hive: b.tools,
      cases,
    });
    return;
  }
  if (args.run) {
    const result = readRun(store, args.run);
    if (args.json) display({ ...result, capacity: store.capacity() });
    else console.log(reportSummary(result, args.detail));
    return;
  }
  const links = reproductionLinks(store);
  const since = args.since ? Date.parse(args.since) / 1000 : undefined;
  if (since !== undefined && !Number.isFinite(since))
    throw new QAError("Invalid ISO-8601 start time.");
  const history = [];
  for (const run of names(store.runs)) {
    if (!info(join(store.runs, run, "manifest.json"))) continue;
    const result = readRun(store, run, links);
    const plan = result.manifest;
    if (
      (args.suite && args.suite !== plan.suite) ||
      (args.hiveSha && args.hiveSha !== plan.tools.hive_source_sha) ||
      (args.hiveHash && args.hiveHash !== plan.tools.hive_sha256) ||
      (args.fixture && args.fixture !== plan.inputs.fixture) ||
      (since !== undefined && since > plan.started) ||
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
  if (args.json) display({ history, capacity: store.capacity() });
  else
    for (const row of history) {
      const attention = Object.entries(row.counts).reduce(
        (n, [verdict, count]) =>
          n + (["passed", "skipped"].includes(verdict) ? 0 : count),
        0,
      );
      console.log(
        `${row.run}  ${timeline(row.finished ?? row.started)}  ${row.state}  attention ${attention}`,
      );
      console.log(`  ${row.suite ?? "Selected cases"} · use report ${row.run}`);
      console.log(
        `  Attempts ${row.attempts} · Earlier failed attempts ${row.prior_failures}`,
      );
      if (row.origin) {
        console.log(`  From ${link(row.origin.run)}`);
        console.log(
          `  Original failed cases ${row.origin.cases.filter((item) => item.verdict === "failed").length}`,
        );
      }
      for (const child of row.follow_ups)
        console.log(`  Follow-up ${link(child)}`);
    }
}

export function share(store: Store, run: string, evidenceId: string) {
  const [folder, manifest] = runDir(store, run);
  return store.locked(() => {
    if (store.protectReason(run))
      throw new QAError(
        "Active or unresolved source evidence cannot be shared.",
      );
    const directory = privateDir(join(folder, "shared"), true);
    const selected = join(directory, identifier(evidenceId));
    const summary = join(selected, "summary.json");
    if (info(summary) && info(join(selected, "evidence.json"))?.isFile())
      return { path: summary, already_published: true };
    if (info(selected))
      throw new QAError("An incomplete share is preserved for inspection.");
    const item = Array.from(store.pruneCandidates([run])).find(
      (item) => item.id === evidenceId && item.complete,
    );
    if (item?.grade !== "private_raw")
      throw new QAError("Requested raw evidence is unavailable.");
    const original = within(folder, item.path);
    if (digest(original) !== item.sha256)
      throw new QAError("Raw evidence digest changed.");
    let payload: { command?: string; error?: { code?: string } };
    try {
      payload = JSON.parse(fs.readFileSync(original, "utf8"));
    } catch {
      payload = {};
    }
    const code = readJson(join(dirname(original), "exit.json"));
    const bytes = encode({
      command: payload?.command ?? null,
      error_code: payload?.error?.code ?? null,
      process_exit: code.process_exit,
      source_evidence: evidenceId,
      redactions: [
        "raw arguments, paths, body, credentials and diagnostic text omitted",
      ],
    });
    const timestamp = now();
    const meta: Evidence[] = [
      {
        id: key(),
        path: relative(folder, summary),
        grade: "shareable_copy",
        producer: "redacted summary",
        length: bytes.length,
        sha256: hash(bytes),
        complete: true,
        published: timestamp,
        expires: timestamp + manifest.policy.shareable_copy_seconds,
      },
    ];
    const note = encode(meta);
    store.gate(bytes.length + note.length);
    privateDir(selected, true);
    publish(summary, bytes);
    publish(join(selected, "evidence.json"), note);
    return { path: summary, already_published: false };
  });
}
