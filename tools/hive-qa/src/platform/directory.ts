import fs from "node:fs";
import { equal, type Identity, info, names, stamp, uid } from "./files.ts";
import {
  directoryEntries,
  fdPath,
  io,
  openAt,
  QAError,
  unlinkAt,
} from "./linux.ts";

export function lookup(parent: number, name: string): fs.Stats | undefined {
  return info(fdPath(parent, name));
}

export function ownedTree(
  parent: number,
  name: string,
  identity: Identity,
): boolean {
  const entry = lookup(parent, name);
  if (!entry) return false;
  if (
    !entry.isDirectory() ||
    entry.uid !== uid ||
    !equal(stamp(entry), identity)
  ) {
    throw new QAError(
      `Cleanup found a replaced or protected directory: ${name}`,
    );
  }
  return true;
}

export function directory(path: string, parent?: number, identity?: Identity) {
  const fd = openAt(
    path,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    parent,
  );
  try {
    const entry = fs.fstatSync(fd);
    if (entry.uid !== uid || (identity && !equal(stamp(entry), identity))) {
      throw new QAError(
        `Cleanup could not bind the original directory: ${path}`,
      );
    }
    return { fd, [Symbol.dispose]: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function drainTree(fd: number, verify: () => void): void {
  verify();
  const device = fs.fstatSync(fd).dev;
  for (const { name, inode } of directoryEntries(fd)) {
    verify();
    const entry = lookup(fd, name);
    if (
      !entry ||
      entry.ino !== inode ||
      entry.dev !== device ||
      entry.uid !== uid
    ) {
      throw new QAError(`Cleanup found a changed or foreign entry: ${name}`);
    }
    if (entry.isDirectory()) {
      const identity = stamp(entry);
      using child = directory(name, fd, identity);
      const verifyChild = () => {
        verify();
        if (!ownedTree(fd, name, identity))
          throw new QAError(`Cleanup entry was moved: ${name}`);
      };
      drainTree(child.fd, verifyChild);
      verifyChild();
      unlinkAt(fd, name, true);
      if (fs.fstatSync(child.fd).nlink)
        throw new QAError(
          `Cleanup directory was renamed before removal: ${name}`,
        );
    } else {
      verify();
      const current = lookup(fd, name);
      if (!current || !equal(stamp(entry), stamp(current)))
        throw new QAError(`Cleanup entry was replaced: ${name}`);
      unlinkAt(fd, name);
    }
  }
  verify();
  if (names(fdPath(fd)).length)
    throw new QAError("Cleanup directory gained entries during removal.");
  io.sync(fd);
}

// Capture the directory entry's inode at enumeration, before evaluating descendants.
export const tree = { drain: drainTree };
