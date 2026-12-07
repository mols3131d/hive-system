import fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";
import { directory } from "../platform/directory.ts";
import {
  acquireLock,
  canonical,
  digest,
  encode,
  equal,
  fileBytes,
  files,
  hash,
  identifier,
  info,
  key,
  names,
  now,
  privateDir,
  publish,
  readJson,
  stamp,
  syncDir,
  uid,
  within,
  writeAll,
} from "../platform/files.ts";
import { errorCode, io, message, openAt, QAError } from "../platform/linux.ts";

export type Tools = Record<
  "hive" | "hive_sha256" | "hive_source_sha" | "dolt" | "dolt_sha256",
  string
>;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
export const MIB = 1024 * 1024;

export function parseRecordedJson(raw: Buffer): unknown {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(raw);
  const record: unknown = JSON.parse(text);
  // JSON.parse accepts duplicate keys. Only check legacy formatting with
  // the stricter parser, since the canonical encoder emits unique keys.
  if (
    !raw.equals(encode(record)) &&
    parseDocument(text, { schema: "json", uniqueKeys: true }).errors.length
  )
    throw new QAError("Invalid JSON record or duplicate fields.");
  return record;
}

const DAY = 86400;
export const RESERVATION_PUBLICATION = "reservation-publication.json";
const DEFAULTS = {
  capacity_mib: 1024,
  private_raw_retention_days: 7,
  shareable_copy_retention_days: 30,
};
const LIMITS = {
  capacity_mib: 1048576,
  private_raw_retention_days: 3650,
  shareable_copy_retention_days: 3650,
};
const policyKeys = Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[];
const toolKeys = [
  "hive",
  "hive_sha256",
  "hive_source_sha",
  "dolt",
  "dolt_sha256",
];
const DELETE_RECORD = 2048;
const DELETE_BUDGET = 3 * DELETE_RECORD;
const RUN_RESERVE = 384 * 1024;
const FINISH_RESERVE = 64 * 1024;
const RECOVERY_RESERVE = FINISH_RESERVE / 2;
const TERMINAL_RESERVE = 8 * 1024;
const CLEANUP_RESERVE = FINISH_RESERVE - RECOVERY_RESERVE - TERMINAL_RESERVE;
// Sized for the encoded records, including quoted diagnostics and both
// evidence paths. The reservation covers the temporary name until rename.
const STEP_RECORDS = { "exit.json": 4096, "evidence.json": 8192 };
const ATTEMPT_RECORDS = { "result.json": 8192 };
type ReleaseStatus =
  | "absent"
  | "unverified"
  | "released"
  | "execution-not-started";

export interface Policy {
  schema: number;
  config_path: string;
  config_sha256: string;
  capacity_bytes: number;
  deletion_budget: number;
  private_raw_seconds: number;
  shareable_copy_seconds: number;
  adopted?: number;
}

export interface Evidence {
  id: string;
  path: string;
  grade: string;
  producer?: string;
  length: number;
  sha256: string;
  published: number;
  expires: number;
  complete?: boolean;
  missing_reason?: string | null;
}

export function config(
  path: string,
  explicit: boolean,
): [Policy, Partial<Tools>, { suite?: string }] {
  canonical(path);
  let raw = Buffer.alloc(0);
  const limit = 64 * 1024;
  try {
    const fd = openAt(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const entry = fs.fstatSync(fd);
      if (!entry.isFile() || entry.uid !== uid || entry.mode & 0o022) {
        throw new QAError(
          "QA config must be a user-owned regular file without group/other write access.",
        );
      }
      if (entry.size > limit)
        throw new QAError("QA configuration is larger than 64 KiB.");
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(
          fd,
          bytes,
          length,
          bytes.length - length,
          null,
        );
        if (!count) break;
        length += count;
      }
      if (length > limit)
        throw new QAError("QA configuration is larger than 64 KiB.");
      raw = bytes.subarray(0, length);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    if (explicit) throw new QAError(`QA configuration does not exist: ${path}`);
  }
  const lineCounter = new LineCounter();
  const document = parseDocument(
    new TextDecoder("utf-8", { fatal: true }).decode(raw),
    {
      intAsBigInt: true,
      lineCounter,
      merge: false,
      prettyErrors: false,
      schema: "core",
      strict: true,
      uniqueKeys: true,
    },
  );
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const { line, col } = lineCounter.linePos(problem.pos[0]);
    throw new QAError(
      `Invalid QA YAML at line ${line}, column ${col}: ${problem.message}`,
    );
  }
  function mapping(
    node: unknown,
    name: string,
    allowed: readonly string[],
  ): Map<string, unknown> {
    const entries = new Map<string, unknown>();
    if (node === undefined) return entries;
    if (!isMap(node) || node.tag) {
      throw new QAError(`QA YAML ${name} must be a mapping.`);
    }
    for (const { key, value } of node.items) {
      if (!isScalar(key) || key.tag || typeof key.value !== "string") {
        throw new QAError(`QA YAML ${name} keys must be strings.`);
      }
      if (!allowed.includes(key.value)) {
        throw new QAError(`Unknown QA configuration key: ${name}.${key.value}`);
      }
      entries.set(key.value, value);
    }
    return entries;
  }
  const sections = mapping(document.contents ?? undefined, "root", [
    "results",
    "tools",
    "qa",
  ]);
  const results = mapping(sections.get("results"), "results", policyKeys);
  function strings(name: string, allowed: readonly string[]) {
    const entries = mapping(sections.get(name), name, allowed);
    return Object.fromEntries(
      [...entries].map(([key, node]) => {
        if (!isScalar(node) || node.tag || typeof node.value !== "string") {
          throw new QAError(`QA YAML ${name}.${key} must be a string.`);
        }
        return [key, node.value];
      }),
    );
  }
  const tools = strings("tools", toolKeys);
  const defaults = strings("qa", ["suite"]);
  const values = { ...DEFAULTS };
  for (const [name, node] of results) {
    const key = name as keyof typeof DEFAULTS;
    const value = isScalar(node) && !node.tag ? node.value : undefined;
    if (
      typeof value !== "bigint" ||
      value < 1n ||
      value > BigInt(LIMITS[key])
    ) {
      const unit = key === "capacity_mib" ? "MiB" : "days";
      throw new QAError(
        `Invalid result policy value: results.${key} must be an integer from 1 to ${LIMITS[key]} (${unit}).`,
      );
    }
    values[key] = Number(value);
  }
  return [
    {
      schema: 1,
      config_path: path,
      config_sha256: hash(raw),
      capacity_bytes: values.capacity_mib * MIB,
      deletion_budget: DELETE_BUDGET,
      private_raw_seconds: values.private_raw_retention_days * DAY,
      shareable_copy_seconds: values.shareable_copy_retention_days * DAY,
    },
    tools as Partial<Tools>,
    defaults,
  ];
}

const sum = (values: Iterable<number>) =>
  Array.from(values).reduce((total, value) => total + value, 0);

type BudgetClass = "ordinary" | "recovery" | "cleanup" | "terminal";
type RunBudget = {
  available: Record<BudgetClass, number>;
  pending: Map<string, number>;
  total: number;
};

function budgetClass(path: string): BudgetClass {
  const parts = path.split("/");
  const name = parts.at(-1);
  if (
    parts.length === 1 &&
    ["interrupted.json", "released.json", "result.json"].includes(path)
  )
    return "terminal";
  if (
    parts[0] === "cleanup" &&
    parts.length === 2 &&
    /^[ab](\.(?:intent|binding|unresolved))?\.json$/.test(name ?? "")
  )
    return "cleanup";
  if (parts[0] === "cleanup" || parts[0] === "reconciliation")
    return "recovery";
  return "ordinary";
}

function completionRecords(path: string): Record<string, number> | undefined {
  const parts = path.split("/");
  const name = parts.at(-1);
  if (parts.at(-3) === "steps" && name === "invocation.json")
    return STEP_RECORDS;
  if (parts[0] === "cases" && parts.length === 5 && name === "attempt.json")
    return ATTEMPT_RECORDS;
}

function remainingBudget(run: string, reserved: number): RunBudget {
  const used = { ordinary: 0, recovery: 0, cleanup: 0, terminal: 0 };
  const published = new Set<string>();
  const staged = new Map<string, number>();
  for (const file of files(run)) {
    const path = relative(run, file);
    const stage = /^\.(.+)\.[a-f0-9]{32}\.stage$/.exec(basename(path));
    const destination = stage ? join(dirname(path), stage[1]) : path;
    const size = fs.lstatSync(file).size;
    used[budgetClass(destination)] += size;
    if (stage) staged.set(destination, (staged.get(destination) ?? 0) + size);
    else published.add(destination);
  }
  // Only a published admission reserves completion space. Staged bytes are
  // already charged above, so each pending record reserves its unwritten part.
  const pending = new Map<string, number>();
  for (const marker of published) {
    const records = completionRecords(marker);
    if (!records) continue;
    const missing = Object.entries(records)
      .map(([name, bound]) => [join(dirname(marker), name), bound] as const)
      .filter(([name]) => !published.has(name));
    if (
      !missing.length ||
      readJson<{ completion_reserved?: boolean }>(join(run, marker))
        .completion_reserved !== true
    )
      continue;
    for (const [name, bound] of missing) {
      const balance = Math.max(0, bound - (staged.get(name) ?? 0));
      pending.set(name, balance);
      used[budgetClass(name)] += balance;
    }
  }
  const recovery = RECOVERY_RESERVE - used.recovery;
  const cleanup = CLEANUP_RESERVE - used.cleanup;
  const terminal = TERMINAL_RESERVE - used.terminal;
  // Protected work can use free ordinary space. Excess in one protected
  // class never reduces credit in another class.
  const available = {
    ordinary: Math.max(
      0,
      reserved -
        FINISH_RESERVE -
        used.ordinary +
        Math.min(0, recovery) +
        Math.min(0, cleanup) +
        Math.min(0, terminal),
    ),
    recovery: Math.max(0, recovery),
    cleanup: Math.max(0, cleanup),
    terminal: Math.max(0, terminal),
  };
  return {
    available,
    pending,
    total: sum(Object.values(available)) + sum(pending.values()),
  };
}

function totalReserved(reserves: Map<string, RunBudget>): number {
  return sum(Array.from(reserves.values(), ({ total }) => total));
}

const changed = (wanted: Policy, effective: Policy) =>
  Object.entries(wanted).some(
    ([key, value]) => value !== effective[key as keyof Policy],
  );

export interface Deletion {
  evidence: string;
  run: string;
  path: string;
  sha256: string;
  length: number;
  device: number;
  inode: number;
  policy: string;
  grade: string;
  reason: string;
  timestamp: number;
  state?: string;
}

export class Store {
  readonly root: string;
  readonly policyPath: string;
  readonly runs: string;
  readonly reservations: string;
  readonly retention: string;
  readonly configPath: string;
  readonly explicit: boolean;

  constructor(
    base: string,
    configPath: string,
    explicit: boolean,
    create = false,
  ) {
    this.root = join(base, "hive-qa-results");
    this.policyPath = join(this.root, "policy.json");
    this.configPath = configPath;
    this.explicit = explicit;
    if (create) config(configPath, explicit);
    privateDir(this.root, create);
    if (create) {
      const unlock = acquireLock(join(this.root, ".lock"), true);
      try {
        if (!info(this.policyPath)) {
          if (names(this.root).some((entry) => entry !== ".lock")) {
            throw new QAError(
              "Refusing to adopt an existing results directory.",
            );
          }
          this.adopt(config(configPath, explicit)[0], true);
        }
        for (const name of ["runs", "reservations", "retention"])
          privateDir(join(this.root, name), true);
      } finally {
        unlock();
      }
    }
    this.runs = privateDir(join(this.root, "runs"));
    this.reservations = privateDir(join(this.root, "reservations"));
    this.retention = privateDir(join(this.root, "retention"));
  }

  locked<T>(action: () => T): T {
    const unlock = acquireLock(join(this.root, ".lock"));
    try {
      return action();
    } finally {
      unlock();
    }
  }

  policy(): Policy {
    const effective = readJson<Policy>(this.policyPath);
    if (effective.config_path !== this.configPath) {
      throw new QAError(
        "This results root is bound to a different configuration path.",
      );
    }
    return effective;
  }

  releaseStatus(run: string): ReleaseStatus {
    try {
      using folder = directory(join(this.runs, identifier(run)));
      let fd: number;
      try {
        fd = openAt(
          "released.json",
          O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
          folder.fd,
        );
      } catch (error) {
        return errorCode(error) === "ENOENT" ? "absent" : "unverified";
      }
      try {
        const entry = fs.fstatSync(fd);
        if (!entry.isFile() || entry.size > TERMINAL_RESERVE)
          return "unverified";
        const bytes = Buffer.alloc(entry.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = fs.readSync(
            fd,
            bytes,
            length,
            bytes.length - length,
            null,
          );
          if (!count) break;
          length += count;
        }
        if (length !== entry.size) return "unverified";
        const record = parseRecordedJson(bytes.subarray(0, length));
        if (!record || typeof record !== "object" || Array.isArray(record))
          return "unverified";
        const { timestamp, reason } = record as Record<string, unknown>;
        if (
          typeof timestamp !== "number" ||
          !Number.isFinite(timestamp) ||
          timestamp < 0 ||
          (reason !== undefined && reason !== "execution-not-started") ||
          Object.keys(record).some(
            (name) => name !== "timestamp" && name !== "reason",
          )
        )
          return "unverified";
        return reason ?? "released";
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return "unverified";
    }
  }

  isReleased(run: string): boolean {
    const status = this.releaseStatus(run);
    return status === "released" || status === "execution-not-started";
  }

  obligations(): [Map<string, RunBudget>, number, number] {
    const reserves = new Map<string, RunBudget>();
    for (const name of names(join(this.root, "runs"))) {
      const run = join(this.root, "runs", name);
      const budget = join(run, "budget.json");
      if (info(budget) && !this.isReleased(name)) {
        const value = readJson<{ active: boolean; bytes: number }>(budget);
        if (value.active) {
          if (
            !Number.isSafeInteger(value.bytes) ||
            value.bytes < FINISH_RESERVE
          ) {
            throw new QAError(`Invalid active run budget: ${name}`);
          }
          reserves.set(name, remainingBudget(run, value.bytes));
        }
      }
    }
    const used = fileBytes(join(this.root, "retention"));
    return [reserves, Math.max(0, DELETE_BUDGET - used), used];
  }

  capacity() {
    const effective = this.policy();
    let configError: string | null = null;
    let requested: Policy | null = null;
    try {
      requested = config(this.configPath, this.explicit)[0];
    } catch (error) {
      configError = message(error);
    }
    const used = fileBytes(this.root);
    const [reserves, standing, inProgress] = this.obligations();
    const reserved = totalReserved(reserves);
    const policyCost =
      requested && changed(requested, effective)
        ? encode({ ...requested, adopted: now() }).length
        : 0;
    const required = used + reserved + standing + policyCost;
    return {
      effective,
      requested,
      used,
      run_reserved: reserved,
      retention_reserved: standing,
      retention_in_progress: inProgress,
      minimum_capacity_mib: Math.ceil(required / MIB),
      deferred: !requested || requested.capacity_bytes < required,
      config_error: configError,
    };
  }

  adopt(requested: Policy, initial = false): void {
    const bytes = encode({ ...requested, adopted: now() });
    const [reserves, standing] = this.obligations();
    if (
      fileBytes(this.root) + totalReserved(reserves) + standing + bytes.length >
      requested.capacity_bytes
    ) {
      throw new QAError(
        "Requested capacity cannot hold the files, active reserves and deletion budget.",
      );
    }
    publish(this.policyPath, bytes, !initial);
  }

  gate(
    size: number,
    {
      run,
      path,
      essential = false,
      addReserve = 0,
    }: {
      run?: string;
      path?: string;
      essential?: boolean;
      addReserve?: number;
    } = {},
  ): Policy {
    let effective = this.policy();
    if (!essential) {
      const current = this.capacity();
      if (current.deferred || !current.requested) {
        throw new QAError(
          `Results policy deferred (minimum ${current.minimum_capacity_mib} MiB): ${current.config_error ?? "files and reservations exceed requested capacity"}`,
        );
      }
      if (changed(current.requested, effective)) {
        this.adopt(current.requested);
        effective = this.policy();
      }
    }
    const [reserves, standing] = this.obligations();
    const directory =
      run === undefined ? undefined : join(this.runs, identifier(run));
    const insideRun =
      directory !== undefined && path?.startsWith(`${directory}/`);
    const local = insideRun && path ? relative(directory, path) : undefined;
    const category = local ? budgetClass(local) : "ordinary";
    if (category !== "ordinary" && !essential) {
      throw new QAError(
        "Only required exit and recovery writes may use the protected result budget.",
      );
    }
    // Bytes published outside the run cannot consume that run's reservation:
    // they would increase physical usage without reducing its on-disk balance.
    const own = insideRun && run !== undefined ? reserves.get(run) : undefined;
    const spendable =
      own && local
        ? own.available.ordinary +
          (category === "ordinary" ? 0 : own.available[category]) +
          (own.pending.get(local) ?? 0)
        : 0;
    const needed =
      fileBytes(this.root) +
      totalReserved(reserves) +
      standing +
      Math.max(0, size - spendable) +
      addReserve;
    if (needed > effective.capacity_bytes) {
      throw new QAError(
        `Result capacity exhausted: need ${needed} bytes, effective ${effective.capacity_bytes} bytes.`,
      );
    }
    return effective;
  }

  startRun(
    run: string,
    manifest: (policy: Policy) => unknown,
    initialReservation?: unknown,
  ): string {
    const directory = join(this.runs, identifier(run));
    this.locked(() => {
      const bytes = encode(manifest(this.gate(0)));
      const initial =
        initialReservation === undefined
          ? undefined
          : encode(initialReservation);
      const minimum =
        bytes.length +
        (initial?.length ?? 0) +
        FINISH_RESERVE +
        encode({ active: true, bytes: Number.MAX_SAFE_INTEGER }).length;
      const reserve = Math.max(RUN_RESERVE, minimum);
      this.gate(0, { addReserve: reserve });
      // Publish the whole run in one rename. Staging lives outside runs so
      // its file bytes count toward capacity without activating its budget.
      const staging = join(this.root, `.${run}.${key()}.stage`);
      fs.mkdirSync(staging, { mode: 0o700 });
      publish(join(staging, "manifest.json"), bytes);
      if (initial) publish(join(staging, RESERVATION_PUBLICATION), initial);
      publish(
        join(staging, "budget.json"),
        encode({ active: true, bytes: reserve }),
      );
      io.renameNew(staging, directory);
      syncDir(this.runs);
      syncDir(this.root);
      syncDir(dirname(this.root));
    });
    return directory;
  }

  beginRecord(
    path: string,
    value: Record<string, unknown>,
    run: string,
    essential = false,
  ): void {
    const directory = join(this.runs, identifier(run));
    const local = relative(directory, path);
    const records = completionRecords(local);
    if (!records || within(directory, local) !== path)
      throw new QAError("Invalid QA record admission path.");
    const bytes = encode({ ...value, completion_reserved: true });
    this.locked(() => {
      // Publish the invocation or attempt only after the stage and all its
      // terminal records fit. The published marker carries the reservation
      // across process death and is visible to every writer under this lock.
      this.gate(bytes.length + sum(Object.values(records)), {
        run,
        path,
        essential,
      });
      publish(path, bytes);
    });
  }

  startAttempt(
    path: string,
    value: Record<string, unknown>,
    run: string,
  ): void {
    fs.mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    fs.mkdirSync(path, { mode: 0o700 });
    this.beginRecord(join(path, "attempt.json"), value, run);
  }

  putVerdict(path: string, value: unknown, run: string): void {
    fs.mkdirSync(path, { mode: 0o700, recursive: true });
    this.put(join(path, "result.json"), value, run, true);
  }

  publishBatch<T>(
    prepare: () => {
      value: T;
      writes: { path: string; bytes: Buffer; replace?: boolean }[];
      run?: string;
    },
  ): T {
    return this.locked(() => {
      const { value, writes, run } = prepare();
      if (!writes.length) return value;
      const runRoot =
        run === undefined ? undefined : join(this.runs, identifier(run));
      let localPath: string | undefined;
      let localBytes = 0;
      let sharedBytes = 0;
      for (const { path, bytes } of writes) {
        if (within(this.root, relative(this.root, path)) !== path)
          throw new QAError("Invalid QA batch destination.");
        if (runRoot && path.startsWith(`${runRoot}/`)) {
          if (budgetClass(relative(runRoot, path)) !== "ordinary")
            throw new QAError(
              "Batch publication requires ordinary result space.",
            );
          localPath = path;
          localBytes += bytes.length;
        } else sharedBytes += bytes.length;
      }
      // Include all the staging bytes while the lock protects admission and
      // publication. External slot records cannot draw on a run's balance.
      this.gate(localBytes, { run, path: localPath, addReserve: sharedBytes });
      for (const { path, bytes, replace } of writes) {
        privateDir(dirname(path), true);
        publish(path, bytes, replace);
      }
      return value;
    });
  }

  put(
    path: string,
    value: unknown,
    run?: string,
    essential = false,
    replace = false,
  ): void {
    const bytes = encode(value);
    this.locked(() => {
      this.gate(bytes.length, { run, path, essential });
      publish(path, bytes, replace);
    });
  }

  append(fd: number, bytes: Buffer, run: string, essential = false): void {
    this.locked(() => {
      const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
      this.gate(bytes.length, { run, path, essential });
      writeAll(fd, bytes);
    });
  }

  release(run: string): void {
    this.put(
      join(this.runs, run, "budget.json"),
      { active: false, bytes: 0 },
      run,
      true,
      true,
    );
  }

  deletionRecords(run: string): Deletion[] {
    const directory = join(this.runs, run, "deletions");
    return names(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readJson<Deletion>(join(directory, name)));
  }

  protectReason(run: string): string | null {
    const folder = join(this.runs, run);
    if (info(join(folder, "pinned.json"))) return "pinned";
    return this.isReleased(run) ? null : "active or unresolved";
  }

  *pruneCandidates(
    runIds: Iterable<string>,
    when = now(),
  ): Generator<Evidence & { run: string; protected: string | null }> {
    for (const run of runIds) {
      const folder = join(this.runs, identifier(run));
      const protectedReason = this.protectReason(run);
      for (const metadata of files(folder)) {
        if (basename(metadata) !== "evidence.json") continue;
        for (const item of readJson<Evidence[]>(metadata)) {
          if (!info(within(folder, item.path))?.isFile()) continue;
          yield {
            ...item,
            run,
            protected:
              protectedReason ?? (item.expires > when ? "not expired" : null),
          };
        }
      }
    }
  }

  prune(evidenceId: string, when = now()): Deletion {
    return this.locked(() => {
      if (names(this.retention).length)
        throw new QAError(
          "An incomplete evidence deletion protects the standing budget.",
        );
      const runs = names(this.runs).filter((name) =>
        info(join(this.runs, name, "manifest.json")),
      );
      const candidate = Array.from(this.pruneCandidates(runs, when)).find(
        (item) => item.id === evidenceId,
      );
      if (!candidate || candidate.protected)
        throw new QAError(
          `Evidence is unavailable or protected: ${evidenceId}`,
        );
      const run = candidate.run;
      const target = within(join(this.runs, run), candidate.path);
      const entry = fs.lstatSync(target);
      if (
        entry.nlink !== 1 ||
        entry.size !== candidate.length ||
        digest(target) !== candidate.sha256
      ) {
        throw new QAError("Evidence file identity changed.");
      }
      const policy = this.policy();
      const note: Deletion = {
        evidence: evidenceId,
        run,
        path: candidate.path,
        sha256: candidate.sha256,
        length: entry.size,
        device: entry.dev,
        inode: entry.ino,
        policy: policy.config_sha256,
        grade: candidate.grade,
        reason: "retention expired",
        timestamp: now(),
      };
      const intended = encode({ ...note, state: "unconfirmed" });
      const confirmed = encode({ ...note, state: "expired" });
      if (Math.max(intended.length, confirmed.length) > DELETE_RECORD)
        throw new QAError("Deletion metadata exceeds its schema bound.");
      const stats = this.capacity();
      if (
        stats.used +
          stats.run_reserved +
          DELETE_BUDGET +
          confirmed.length -
          entry.size >
        policy.capacity_bytes
      ) {
        throw new QAError(
          "Deleting this file would not replenish the standing deletion budget.",
        );
      }
      const records = privateDir(join(this.runs, run, "deletions"), true);
      const intent = join(this.retention, "intent.json");
      const ready = join(this.retention, "confirmation");
      try {
        const fd = fs.openSync(ready, "wx", 0o600);
        try {
          io.allocate(fd, confirmed.length);
          writeAll(fd, confirmed);
          io.sync(fd);
        } finally {
          fs.closeSync(fd);
        }
        publish(intent, intended);
        const current = fs.lstatSync(target);
        if (
          !equal(stamp(current), stamp(entry)) ||
          current.size !== entry.size ||
          digest(target) !== candidate.sha256
        ) {
          throw new QAError("Evidence was replaced before removal.");
        }
        fs.unlinkSync(target);
        syncDir(dirname(target));
        io.renameNew(ready, join(records, `${evidenceId}.json`));
        syncDir(records);
        fs.unlinkSync(intent);
        syncDir(this.retention);
      } catch (error) {
        if (errorCode(error) === "ENOSPC") {
          const available = fs.statfsSync(this.root);
          throw new QAError(
            `Evidence deletion needs filesystem blocks or inodes. Available blocks ${available.bavail}, inodes ${available.ffree}. Preserved the deletion records for explicit reconciliation.`,
            { cause: error },
          );
        }
        throw error;
      }
      return note;
    });
  }

  reconcileDeletion() {
    return this.locked(() => {
      const intent = join(this.retention, "intent.json");
      const ready = join(this.retention, "confirmation");
      if (!info(intent)) {
        if (info(ready)) {
          if (names(this.retention).some((entry) => entry.endsWith(".stage"))) {
            throw new QAError(
              "Inspect incomplete intent publication before releasing the deletion budget.",
            );
          }
          fs.unlinkSync(ready);
          syncDir(this.retention);
        }
        return { state: "no-confirmed-intent" };
      }
      const note = readJson<Deletion>(intent);
      const run = join(this.runs, identifier(note.run));
      const destination = join(
        run,
        "deletions",
        `${identifier(note.evidence)}.json`,
      );
      const source = within(run, note.path);
      if (info(destination)) syncDir(dirname(destination));
      else if (!info(source)?.isFile() || digest(source) !== note.sha256)
        return { state: "unconfirmed", intent: note };
      if (info(ready)) fs.unlinkSync(ready);
      fs.unlinkSync(intent);
      syncDir(this.retention);
      return { state: "resolved", intent: note };
    });
  }
}

export function toolPaths(
  tools: Partial<Tools>,
  configPath: string,
): Partial<Tools> {
  const result = { ...tools };
  for (const name of ["hive", "dolt"] as const) {
    const value = result[name];
    if (value && !isAbsolute(value)) {
      if (value.split("/").includes(".."))
        throw new QAError("Tool path must not contain traversal.");
      result[name] = join(dirname(configPath), value);
    }
  }
  return result;
}
