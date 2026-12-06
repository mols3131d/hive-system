import fs from "node:fs";
import { join } from "node:path";
import { getSystemErrorName } from "node:util";
import { errorCode, QAError, requireFfi } from "./runtime.ts";

export { errorCode, message, QAError } from "./runtime.ts";

// Linux/glibc, 64-bit. Keep descriptor-relative mutations in libc and use
// procfs only for reading through an already-open directory descriptor.
const { dlopen, getInt32, getUint16, getUint64, setInt32, toBuffer } =
  requireFfi();
const int = "int32";
const { functions: libc } = dlopen("libc.so.6", {
  __errno_location: { return: "pointer", arguments: [] },
  openat: { return: int, arguments: [int, "string", int, "uint32"] },
  renameat2: {
    return: int,
    arguments: [int, "string", int, "string", "uint32"],
  },
  unlinkat: { return: int, arguments: [int, "string", int] },
  mkdirat: { return: int, arguments: [int, "string", "uint32"] },
  flock: { return: int, arguments: [int, int] },
  fgetxattr: {
    return: "int64",
    arguments: [int, "string", "buffer", "uint64"],
  },
  fsetxattr: {
    return: int,
    arguments: [int, "string", "buffer", "uint64", int],
  },
  fremovexattr: { return: int, arguments: [int, "string"] },
  posix_fallocate: { return: int, arguments: [int, "int64", "int64"] },
  socket: { return: int, arguments: [int, int, int] },
  bind: { return: int, arguments: [int, "buffer", "uint32"] },
  getsockname: { return: int, arguments: [int, "buffer", "buffer"] },
  fdopendir: { return: "pointer", arguments: [int] },
  readdir64: { return: "pointer", arguments: ["pointer"] },
  closedir: { return: int, arguments: ["pointer"] },
});
const errno = libc.__errno_location();
const atCwd = -100;
const atRemovedir = 0x200;
const closeOnExec = 0x80000;

function syscallError(operation: string, number: number, path?: string): never {
  const code = getSystemErrorName(-number);
  throw Object.assign(
    new Error(`${operation}: ${code}${path === undefined ? "" : `: ${path}`}`),
    {
      code,
      errno: -number,
    },
  );
}

function check(result: number, operation: string, path?: string): number {
  return result < 0 ? syscallError(operation, getInt32(errno), path) : result;
}

function pathname(name: string, directory?: number): string {
  if (
    name.includes("\0") ||
    (directory !== undefined &&
      (name === "" || name === "." || name === ".." || name.includes("/")))
  ) {
    throw new QAError("Invalid descriptor-relative path.");
  }
  return name;
}

export const io = {
  write: fs.writeSync,
  sync: fs.fsyncSync,
  renameNew(
    source: string,
    target: string,
    sourceFd?: number,
    targetFd?: number,
  ): void {
    check(
      libc.renameat2(
        sourceFd ?? atCwd,
        pathname(source, sourceFd),
        targetFd ?? atCwd,
        pathname(target, targetFd),
        1,
      ),
      "renameat2(RENAME_NOREPLACE)",
      target,
    );
  },
  allocate(fd: number, bytes: number): void {
    const code = libc.posix_fallocate(fd, 0n, BigInt(bytes));
    if (code !== 0) syscallError("posix_fallocate", code);
  },
};

export function openAt(
  name: string,
  flags: number,
  directory?: number,
  mode = 0,
): number {
  return check(
    libc.openat(
      directory ?? atCwd,
      pathname(name, directory),
      flags | closeOnExec,
      mode,
    ),
    "openat",
    name,
  );
}

export function fdPath(fd: number, name?: string): string {
  return name === undefined
    ? `/proc/self/fd/${fd}`
    : join(`/proc/self/fd/${fd}`, pathname(name, fd));
}

export function unlinkAt(fd: number, name: string, directory = false): void {
  check(
    libc.unlinkat(fd, pathname(name, fd), directory ? atRemovedir : 0),
    "unlinkat",
    name,
  );
}

export function mkdirAt(fd: number, name: string): void {
  check(libc.mkdirat(fd, pathname(name, fd), 0o700), "mkdirat", name);
}

export function flock(fd: number, blocking: boolean): void {
  check(libc.flock(fd, blocking ? 2 : 6), "flock");
}

export function getTag(fd: number, name: string): string | undefined {
  const value = Buffer.alloc(128);
  const count = libc.fgetxattr(fd, name, value, BigInt(value.length));
  if (count < 0n) {
    const number = getInt32(errno);
    if (getSystemErrorName(-number) === "ENODATA") return undefined;
    syscallError("fgetxattr", number, name);
  }
  return value.toString("latin1", 0, Number(count));
}

export function setTag(
  fd: number,
  name: string,
  text: string,
  replace = false,
): void {
  const value = Buffer.from(text, "ascii");
  check(
    libc.fsetxattr(fd, name, value, BigInt(value.length), replace ? 2 : 1),
    "fsetxattr",
    name,
  );
}

export function removeTag(fd: number, name: string): void {
  check(libc.fremovexattr(fd, name), "fremovexattr", name);
}

export function directoryEntries(
  fd: number,
): { name: string; inode: number }[] {
  // Open through procfs for an independent directory offset on the pinned inode.
  const scan = openAt(
    fdPath(fd),
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  const stream = libc.fdopendir(scan);
  if (!stream) {
    const number = getInt32(errno);
    fs.closeSync(scan);
    syscallError("fdopendir", number);
  }
  try {
    const entries = [];
    while (true) {
      setInt32(errno, 0, 0);
      const entry = libc.readdir64(stream);
      if (!entry) {
        const number = getInt32(errno);
        if (number) syscallError("readdir64", number);
        return entries;
      }
      // Linux dirent64 has d_ino at offset 0, d_reclen at 16 and d_name at 19.
      const length = getUint16(entry, 16) - 19;
      if (length < 1 || length > 264)
        throw new QAError("Invalid Linux directory entry length.");
      const raw = toBuffer(entry + 19n, length);
      const end = raw.indexOf(0);
      if (end < 0 || end > 255)
        throw new QAError("Invalid Linux directory entry name.");
      const name = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(raw.subarray(0, end));
      const inode = Number(getUint64(entry));
      if (!Number.isSafeInteger(inode))
        throw new QAError(
          "Directory entry inode exceeds the QA record format.",
        );
      if (name !== "." && name !== "..") entries.push({ name, inode });
    }
  } finally {
    check(libc.closedir(stream), "closedir");
  }
}

export function loopbackPort(requested = 0): number {
  // sockaddr_in: AF_INET in native order, then the port and address in network order.
  const address = Buffer.alloc(16);
  address.writeUInt16LE(2);
  address.writeUInt16BE(requested, 2);
  address.set([127, 0, 0, 1], 4);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(address.length);
  const fd = check(libc.socket(2, 1 | closeOnExec, 0), "socket");
  try {
    check(
      libc.bind(fd, address, address.length),
      "bind",
      `127.0.0.1:${requested}`,
    );
    check(libc.getsockname(fd, address, size), "getsockname");
    return address.readUInt16BE(2);
  } finally {
    fs.closeSync(fd);
  }
}

export const boot = () =>
  fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
export function processTicks(pid: number): number {
  const value = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(
    value
      .slice(value.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19],
  );
}

export const ownerIdentity = () => ({
  boot: boot(),
  pid: process.pid,
  ticks: processTicks(process.pid),
});

export const owner = () => ({
  ...ownerIdentity(),
  namespace: fs.readlinkSync("/proc/self/ns/pid"),
});
export function ownerAlive(observed: ReturnType<typeof owner>): boolean | null {
  const current = owner();
  if (observed.boot !== current.boot) return false;
  if (observed.namespace !== current.namespace) return null;
  try {
    return processTicks(observed.pid) === observed.ticks;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return false;
  }
}
