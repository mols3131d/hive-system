import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { directory, lookup, ownedTree } from "../platform/directory.ts";
import {
  acquireLock,
  encode,
  equal,
  identity,
  info,
  names,
  now,
  privateDir,
  readJson,
  stamp,
  writeAll,
} from "../platform/files.ts";
import {
  fdPath,
  getTag,
  io,
  mkdirAt,
  openAt,
  QAError,
  removeTag,
  setTag,
} from "../platform/linux.ts";
import {
  bindGeneration,
  CLEANUP_TAG,
  type Confirmation,
  REUSE_CLAIM,
} from "./cleanup.ts";
import type { Reservation, Reservations } from "./reservations.ts";

export function createManagedSlot(
  base: string,
  root: string,
  generation: string,
  reservation: Reservations,
): void {
  const store = reservation.store;
  const sourcePath = privateDir(dirname(root));
  const holdingPath = privateDir(join(base, ".hive-qa-cleanup"), true);
  const slug = basename(root);
  const slot = readJson<Reservation>(reservation.paths[slug]);
  if (
    slot.run !== reservation.run ||
    slot.slug !== slug ||
    slot.phase !== "reserved"
  ) {
    throw new QAError(
      "Directory allocation requires the current slot reservation.",
    );
  }
  const unlock = acquireLock(join(holdingPath, ".pool.lock"), true);
  try {
    using source = directory(sourcePath);
    using holding = directory(holdingPath);
    function verifyParents() {
      if (
        !equal(identity(sourcePath), stamp(fs.fstatSync(source.fd))) ||
        !equal(identity(holdingPath), stamp(fs.fstatSync(holding.fd)))
      ) {
        throw new QAError(
          "Fixture parent was moved or replaced during allocation.",
        );
      }
    }
    function writeMarker(fd: number) {
      const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
      const marker = openAt(
        ".managed-qa.json",
        O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
        fd,
        0o600,
      );
      try {
        writeAll(
          marker,
          encode({
            format: 1,
            generation,
            slug,
            base,
            directory_identity: stamp(fs.fstatSync(fd)),
          }),
        );
        io.sync(marker);
      } finally {
        fs.closeSync(marker);
      }
      io.sync(fd);
    }
    verifyParents();
    for (const name of names(fdPath(holding.fd))) {
      const match = /^\.cleanup-(qa-[0-9a-f]{20})-([ab])$/.exec(name);
      if (!match) continue;
      const [, run, target] = match;
      const folder = join(store.runs, run);
      const record = join(folder, "cleanup", `${target}.json`);
      if (
        !info(join(folder, "released.json"))?.isFile() ||
        !info(record)?.isFile()
      )
        continue;
      const claim = readJson<Confirmation>(record);
      if (
        claim.reusable !== true ||
        claim.outcome !== "cleared" ||
        claim.run !== run ||
        claim.target !== target ||
        claim.quarantine !== join(holdingPath, name) ||
        !equal(claim.holding_identity, stamp(fs.fstatSync(holding.fd)))
      )
        continue;
      function available() {
        let handle: ReturnType<typeof directory> | undefined;
        try {
          handle = directory(name, holding.fd, claim.directory_identity);
          bindGeneration(handle.fd, claim.generation);
          if (
            getTag(handle.fd, REUSE_CLAIM) === undefined &&
            !names(fdPath(handle.fd)).length
          )
            return handle;
        } catch {
          // A pool entry with unprovable identity is never a candidate.
        }
        handle?.[Symbol.dispose]();
      }
      using inode = available();
      if (!inode) continue;
      const evidence = privateDir(
        join(store.runs, reservation.run, "reuse"),
        true,
      );
      store.put(
        join(evidence, `${slug}.json`),
        {
          from_run: run,
          from_target: target,
          from_generation: claim.generation,
          from_workspace_id: claim.workspace_id,
          from_path: claim.quarantine,
          directory_identity: claim.directory_identity,
          run: reservation.run,
          slug,
          root,
          generation,
          timestamp: now(),
        },
        reservation.run,
      );
      const lease = `${reservation.run}/${slug}/${generation}`;
      setTag(inode.fd, REUSE_CLAIM, lease);
      io.sync(inode.fd);
      verifyParents();
      if (
        lookup(source.fd, slug) ||
        !ownedTree(holding.fd, name, claim.directory_identity) ||
        names(fdPath(inode.fd)).length
      ) {
        throw new QAError(
          "The released fixture directory changed before reuse.",
        );
      }
      bindGeneration(inode.fd, claim.generation);
      io.renameNew(name, slug, holding.fd, source.fd);
      io.sync(holding.fd);
      io.sync(source.fd);
      verifyParents();
      if (
        !ownedTree(source.fd, slug, claim.directory_identity) ||
        lookup(holding.fd, name) ||
        names(fdPath(inode.fd)).length
      ) {
        throw new QAError("The fixture directory changed during reuse.");
      }
      bindGeneration(inode.fd, claim.generation);
      if (getTag(inode.fd, REUSE_CLAIM) !== lease)
        throw new QAError("The fixture reuse claim changed.");
      setTag(inode.fd, CLEANUP_TAG, generation, true);
      writeMarker(inode.fd);
      verifyParents();
      if (!ownedTree(source.fd, slug, claim.directory_identity))
        throw new QAError(
          "The reused fixture directory was moved after allocation.",
        );
      removeTag(inode.fd, REUSE_CLAIM);
      io.sync(inode.fd);
      return;
    }
    mkdirAt(source.fd, slug);
    using inode = directory(slug, source.fd);
    writeMarker(inode.fd);
    io.sync(source.fd);
    verifyParents();
  } finally {
    unlock();
  }
}
