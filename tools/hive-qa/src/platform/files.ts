import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { errorCode, flock, io, openAt, QAError } from "./linux.ts";
import type { Product } from "./runtime.ts";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_RDWR } =
  fs.constants;
export const uid = process.getuid?.() ?? -1;
export type Identity = [number, number];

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
