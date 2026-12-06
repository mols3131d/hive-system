import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
} from "node:path";
import { parse } from "smol-toml";
import { errorCode, flock, io, message, openAt, QAError } from "./linux.ts";

export { QAError } from "./linux.ts";
export type Identity = [number, number];
export type Tools = Record<
  "hive" | "hive_sha256" | "hive_source_sha" | "dolt" | "dolt_sha256",
  string
>;
// Product JSON includes fields that depend on the invoked Hive subcommand.
// biome-ignore lint/suspicious/noExplicitAny: These envelopes retain the installed CLI's command-specific fields.
export type Product = Record<string, any>;

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_RDWR } =
  fs.constants;
export const MIB = 1024 * 1024;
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
export const uid = process.getuid?.() ?? -1;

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

export const now = () => Date.now() / 1000;
export const key = () => randomUUID().replaceAll("-", "");
export const hash = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const equal = (left: unknown, right: unknown) =>
  encode(left).equals(encode(right));

export function encode(value: unknown): Buffer {
  const formatted = JSON.stringify(
    value,
    (_key, entry) => {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry)
      ) {
        return Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((name) => [name, entry[name]]),
        );
      }
      return entry;
    },
    2,
  );
  return Buffer.from(`${formatted}\n`);
}

export function identifier(value: string): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(value))
    throw new QAError("Invalid QA identifier.");
  return value;
}

export function info(path: string): fs.Stats | undefined {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}

export function canonical(path: string): string {
  if (!isAbsolute(path) || normalize(path) !== path || path.includes("\0")) {
    throw new QAError(
      `Expected an absolute path without traversal or symlinks: ${path}`,
    );
  }
  let existing = path;
  while (!info(existing)) existing = dirname(existing);
  if (fs.realpathSync.native(existing) !== existing) {
    throw new QAError(
      `Expected an absolute path without traversal or symlinks: ${path}`,
    );
  }
  return path;
}

export function within(root: string, suffix: string): string {
  if (
    typeof suffix !== "string" ||
    isAbsolute(suffix) ||
    suffix.split("/").includes("..")
  ) {
    throw new QAError("Result path leaves its run directory.");
  }
  const path = canonical(join(root, suffix));
  if (path === root || !path.startsWith(`${root}/`))
    throw new QAError("Result path leaves its run directory.");
  return path;
}

export function privateDir(path: string, create = false): string {
  canonical(path);
  if (create && !info(path)) {
    try {
      fs.mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }
  const entry = fs.lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== uid || entry.mode & 0o077) {
    throw new QAError(
      `Expected a private directory owned by this user: ${path}`,
    );
  }
  return path;
}

export function stamp(entry: fs.Stats): Identity {
  if (!Number.isSafeInteger(entry.dev) || !Number.isSafeInteger(entry.ino)) {
    throw new QAError(
      "Directory identity cannot be represented by the QA record format.",
    );
  }
  return [entry.dev, entry.ino];
}

export const identity = (path: string) => stamp(fs.lstatSync(path));

export function readJson<T = Product>(path: string): T {
  canonical(path);
  return JSON.parse(fs.readFileSync(path, "utf8")) as T;
}

export function digest(path: string): string {
  const checksum = createHash("sha256");
  const fd = fs.openSync(path, O_NOFOLLOW | O_RDONLY | O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile())
      throw new QAError(`Expected a regular file: ${path}`);
    const buffer = Buffer.alloc(128 * 1024);
    for (
      let count = fs.readSync(fd, buffer);
      count;
      count = fs.readSync(fd, buffer)
    ) {
      checksum.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return checksum.digest("hex");
}

export function syncDir(path: string): void {
  const fd = openAt(path, O_DIRECTORY | O_NOFOLLOW | O_RDONLY);
  try {
    io.sync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length; ) {
    const count = io.write(fd, bytes, offset, bytes.length - offset);
    if (
      !Number.isInteger(count) ||
      count <= 0 ||
      count > bytes.length - offset
    ) {
      throw new QAError("Evidence write made no valid progress.");
    }
    offset += count;
  }
}

export function publish(path: string, bytes: Buffer, replace = false): void {
  canonical(path);
  const parent = dirname(path);
  const stage = join(parent, `.${basename(path)}.${key()}.stage`);
  const fd = fs.openSync(stage, "wx", 0o600);
  try {
    writeAll(fd, bytes);
    io.sync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (replace) {
    fs.renameSync(stage, path);
  } else {
    try {
      io.renameNew(stage, path);
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        fs.unlinkSync(stage);
        syncDir(parent);
      }
      throw error;
    }
  }
  syncDir(parent);
}

export function acquireLock(
  path: string,
  create = false,
  blocking = true,
): () => void {
  const fd = openAt(
    path,
    O_RDWR | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT : 0),
    undefined,
    0o600,
  );
  try {
    const entry = fs.fstatSync(fd);
    if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1)
      throw new QAError(`Invalid QA lock file: ${path}`);
    flock(fd, blocking);
    if (!equal(identity(path), stamp(entry)))
      throw new QAError(`Lock replaced while opening: ${path}`);
    return () => fs.closeSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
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
  const parsed = parse(new TextDecoder("utf-8", { fatal: true }).decode(raw), {
    integersAsBigInt: true,
  });
  function table(name: string, allowed: string[]): Record<string, unknown> {
    const value = parsed[name] ?? {};
    if (
      !value ||
      typeof value !== "object" ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some((key) => !allowed.includes(key))
    ) {
      throw new QAError(
        `Unknown or invalid QA configuration key in [${name}].`,
      );
    }
    return value as Record<string, unknown>;
  }
  if (
    Object.keys(parsed).some((key) => !["results", "tools", "qa"].includes(key))
  ) {
    throw new QAError("Unknown QA configuration table.");
  }
  const results = table("results", policyKeys);
  const tools = table("tools", toolKeys);
  const defaults = table("qa", ["suite"]);
  const values = { ...DEFAULTS };
  for (const key of policyKeys) {
    const value = results[key] ?? BigInt(DEFAULTS[key]);
    if (
      typeof value !== "bigint" ||
      value < 1n ||
      value > BigInt(LIMITS[key])
    ) {
      throw new QAError(`Invalid result policy value: ${key}`);
    }
    values[key] = Number(value);
  }
  if (
    [...Object.values(tools), ...Object.values(defaults)].some(
      (value) => typeof value !== "string",
    )
  ) {
    throw new QAError("QA defaults and tools must use strings.");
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

export function names(path: string): string[] {
  try {
    return fs
      .readdirSync(path, { encoding: "buffer" })
      .map((entry) => {
        const decoded = entry.toString("utf8");
        if (!Buffer.from(decoded).equals(entry))
          throw new QAError(`Non-UTF-8 entry in ${path}`);
        return decoded;
      })
      .sort();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

export function* files(path: string): Generator<string> {
  for (const name of names(path)) {
    const child = join(path, name);
    const entry = fs.lstatSync(child);
    if (entry.isDirectory()) yield* files(child);
    else if (entry.isFile()) yield child;
    else throw new QAError(`Unexpected entry in the managed results: ${child}`);
  }
}

export function fileBytes(path: string): number {
  let total = 0;
  for (const file of files(path)) total += fs.lstatSync(file).size;
  return total;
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

  obligations(): [Map<string, RunBudget>, number, number] {
    const reserves = new Map<string, RunBudget>();
    for (const name of names(join(this.root, "runs"))) {
      const run = join(this.root, "runs", name);
      const budget = join(run, "budget.json");
      if (info(budget) && !info(join(run, "released.json"))) {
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
    return info(join(folder, "released.json")) ? null : "active or unresolved";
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
