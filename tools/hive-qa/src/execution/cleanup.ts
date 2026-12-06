import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Target } from "../cases/cases.ts";
import { directory, lookup, ownedTree, tree } from "../platform/directory.ts";
import {
  canonical,
  digest,
  equal,
  type Identity,
  identity,
  info,
  names,
  now,
  privateDir,
  readJson,
  stamp,
  uid,
} from "../platform/files.ts";
import {
  fdPath,
  getTag,
  io,
  message,
  openAt,
  QAError,
  setTag,
} from "../platform/linux.ts";
import type { Capture, Product } from "../platform/runtime.ts";
import type { Store } from "../results/store.ts";
import type { Fixture } from "./fixture.ts";
import type { Reservation, Reservations } from "./reservations.ts";

export const CLEANUP_TAG = "user.hive_qa_cleanup_generation";
export const REUSE_CLAIM = "user.hive_qa_reuse_claim";
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

interface Parents {
  source: Identity;
  holding: Identity;
}
export interface Binding {
  run: string;
  target: Target;
  slug: string;
  root: string;
  generation: string;
  directory_identity: Identity;
  workspace_id: string;
  temporary: boolean;
  quarantine: string;
}
interface Intent extends Binding {
  parents?: Parents;
  inode_tag?: string | null;
  stopped: Product;
  stop_verified: boolean;
}
export interface Confirmation extends Binding {
  outcome: "cleared" | "retained" | "already-absent";
  holding_identity: Identity;
  reusable: boolean;
}

export const intentPath = (folder: string, target: Target) =>
  join(folder, "cleanup", `${target}.intent.json`);

function expectedBinding(
  base: string,
  reservation: Reservations,
  target: Target,
  temporary: boolean,
): Binding {
  const slug = reservation.slots[target];
  if (!slug) throw new QAError("Cleanup requires a planned target slot.");
  const original = readJson<Reservation>(reservation.paths[slug]);
  const root = join(canonical(join(base, "hive-qa-sandboxes")), slug);
  if (
    original.run !== reservation.run ||
    original.slug !== slug ||
    original.phase !== "bound" ||
    original.scope?.workspace_root !==
      join(root, ".local/share/hive-qa/workspace") ||
    !original.scope.workspace_id ||
    !original.generation ||
    !original.directory_identity
  ) {
    throw new QAError(
      "Cleanup requires the original bound slot and Workspace.",
    );
  }
  return {
    run: reservation.run,
    target,
    slug,
    root,
    generation: original.generation,
    directory_identity: original.directory_identity,
    workspace_id: original.scope.workspace_id,
    temporary,
    quarantine: join(
      base,
      ".hive-qa-cleanup",
      `.cleanup-${reservation.run}-${target}`,
    ),
  };
}

function boundedRecord(fd: number): Product {
  if (!fs.fstatSync(fd).isFile())
    throw new QAError("Cleanup record is not a regular file.");
  const buffer = Buffer.alloc(4097);
  let length = 0;
  while (length < buffer.length) {
    const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
    if (!read) break;
    length += read;
  }
  if (length > 4096) throw new QAError("Cleanup record is oversized.");
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, length),
      ),
    );
  } catch (error) {
    throw new QAError("Cleanup record is invalid.", { cause: error });
  }
}

function requireGeneration(
  fd: number,
  generation: string,
  marker?: Product,
): void {
  const record = openAt(
    ".managed-qa.json",
    O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
    fd,
  );
  try {
    const value = boundedRecord(record);
    if (
      value?.generation !== generation ||
      (marker &&
        Object.entries(marker).some(
          ([key, expected]) => !equal(value[key], expected),
        ))
    ) {
      throw new QAError(
        "Cleanup generation marker does not match the original slot or identity.",
      );
    }
  } finally {
    fs.closeSync(record);
  }
}

export function bindGeneration(
  fd: number,
  generation: string,
  prepare = false,
  marker?: Product,
): void {
  if (prepare) requireGeneration(fd, generation, marker);
  let tag = getTag(fd, CLEANUP_TAG);
  if (tag === undefined && prepare) {
    setTag(fd, CLEANUP_TAG, generation);
    tag = generation;
  }
  if (tag !== generation)
    throw new QAError(
      "Cleanup directory has no matching reserved inode generation tag.",
    );
  if (prepare) io.sync(fd);
}

async function recordIntent(
  store: Store,
  folder: string,
  binding: Binding,
  fixture: Fixture,
  parents: Parents,
  source: number,
): Promise<void> {
  let stop: Product | null = null;
  if (["running", "starting"].includes(fixture.qa.meta.phase)) {
    stop = await fixture.qa.stop();
    if (stop.process_exit !== "pidfd_verified")
      throw new QAError("Cleanup requires a verified process exit.");
  }
  const stopped = await fixture.qa.assertStopped();
  if (!fixture.qa.meta.stop_verified)
    throw new QAError("Cleanup requires a recorded Hive pidfd-verified stop.");
  let inodeTag = null;
  if (binding.temporary) {
    using original = directory(
      basename(binding.root),
      source,
      binding.directory_identity,
    );
    bindGeneration(original.fd, binding.generation, true);
    inodeTag = binding.generation;
  }
  store.put(
    intentPath(folder, binding.target),
    {
      ...binding,
      parents,
      inode_tag: inodeTag,
      stop,
      stopped,
      stop_verified: true,
      timestamp: now(),
    },
    binding.run,
    true,
  );
}

function syncLegacyBinding(
  path: string,
  parent: number,
  original: Identity,
  proof: unknown,
): void {
  const parentIdentity = stamp(fs.fstatSync(parent));
  const name = basename(path);
  const fd = openAt(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK, parent);
  try {
    const entry = fs.fstatSync(fd);
    if (
      !entry.isFile() ||
      entry.uid !== uid ||
      entry.nlink !== 1 ||
      !equal(stamp(entry), original)
    ) {
      throw new QAError(
        "Legacy cleanup binding is not the original owned record.",
      );
    }
    if (!equal(boundedRecord(fd), proof))
      throw new QAError(
        "Legacy cleanup binding differs from its original intent or parents.",
      );
    const verify = () => {
      const current = lookup(parent, name);
      if (
        !current ||
        !equal(stamp(current), original) ||
        !equal(identity(dirname(path)), parentIdentity)
      ) {
        throw new QAError(
          "Legacy cleanup binding or its parent was moved or replaced.",
        );
      }
    };
    verify();
    try {
      io.sync(fd);
      io.sync(parent);
    } catch (error) {
      throw new QAError(
        `Legacy cleanup binding durability is unresolved: ${message(error)}`,
        { cause: error },
      );
    }
    verify();
  } finally {
    fs.closeSync(fd);
  }
}

function upgradeIntent(
  store: Store,
  path: string,
  binding: Binding,
  intent: Intent,
  parents: Parents,
  present: boolean,
  staged: boolean,
  source: number,
  holding: number,
): string {
  const stopped = intent.stopped;
  if (
    stopped?.workspace_id !== binding.workspace_id ||
    stopped.workspace_root !==
      join(binding.root, ".local/share/hive-qa/workspace") ||
    stopped.active_root !== "matched" ||
    stopped.pending_request !== "unrecorded" ||
    stopped.runtime?.endpoint !== "unrecorded"
  ) {
    throw new QAError(
      "Legacy cleanup intent has no matching stopped, registered Workspace observation.",
    );
  }
  const upgrade = join(dirname(path), `${binding.target}.binding.json`);
  const proof = {
    intent_sha256: digest(path),
    parents,
    inode_tag: binding.generation,
  };
  {
    using parent = directory(dirname(upgrade));
    const entry = lookup(parent.fd, basename(upgrade));
    if (entry) {
      // A name left by renameat2 may still lack its parent fsync.
      syncLegacyBinding(upgrade, parent.fd, stamp(entry), proof);
      return binding.generation;
    }
  }
  if (present === staged)
    throw new QAError(
      "Legacy cleanup needs exactly one observable original directory.",
    );
  using original = directory(
    basename(present ? binding.root : binding.quarantine),
    present ? source : holding,
    binding.directory_identity,
  );
  bindGeneration(original.fd, binding.generation, true, {
    slug: binding.slug,
    base: dirname(dirname(binding.root)),
    directory_identity: binding.directory_identity,
  });
  store.put(upgrade, proof, binding.run, true);
  return binding.generation;
}

function matches(binding: Binding, observed: object): boolean {
  return Object.entries(binding).every(([key, value]) =>
    equal((observed as Product)[key], value),
  );
}

export async function finishCleanup(
  base: string,
  store: Store,
  folder: string,
  reservation: Reservations,
  target: Target,
  temporary: boolean,
  fixture: Fixture | undefined,
  recorder: Capture,
): Promise<void> {
  const evidence = privateDir(join(folder, "cleanup"), true);
  const path = intentPath(folder, target);
  const done = join(evidence, `${target}.json`);
  const unresolved = join(evidence, `${target}.unresolved.json`);
  const binding = expectedBinding(base, reservation, target, temporary);
  let intent = info(path) ? readJson<Intent>(path) : undefined;
  const sourcePath = canonical(dirname(binding.root));
  if (intent?.quarantine === join(sourcePath, basename(binding.quarantine)))
    binding.quarantine = intent.quarantine;
  const holdingPath = privateDir(dirname(binding.quarantine), !intent);
  using source = directory(sourcePath);
  using holding = directory(holdingPath);
  const parents = {
    source: stamp(fs.fstatSync(source.fd)),
    holding: stamp(fs.fstatSync(holding.fd)),
  };
  const verifyParents = () => {
    if (
      !equal(identity(sourcePath), parents.source) ||
      !equal(identity(holdingPath), parents.holding)
    ) {
      throw new QAError("Cleanup parent was moved or replaced.");
    }
  };
  verifyParents();
  if (!intent) {
    if (!fixture || info(done))
      throw new QAError("Missing original stopped fixture or cleanup intent.");
    const unlock = fixture.commandLock();
    try {
      fixture.reconcileBinding(
        readJson<Reservation>(reservation.paths[fixture.slug]),
      );
      fixture.qa.record = recorder;
      await recordIntent(store, folder, binding, fixture, parents, source.fd);
    } finally {
      unlock();
    }
    intent = readJson<Intent>(path);
  }
  if (
    !matches(binding, intent) ||
    !intent.stop_verified ||
    !equal(intent.parents ?? parents, parents)
  ) {
    throw new QAError(
      "Cleanup intent does not match the original reservation, parents and stop proof.",
    );
  }
  const sourceName = basename(binding.root);
  const holdingName = basename(binding.quarantine);
  const original = binding.directory_identity;
  let outcome: Confirmation["outcome"];
  try {
    const present = ownedTree(source.fd, sourceName, original);
    const staged = ownedTree(holding.fd, holdingName, original);
    if (!present && !staged && info(unresolved)) {
      throw new QAError(
        "An absent path cannot resolve this cleanup intent without the original directory.",
      );
    }
    let tag = intent.inode_tag;
    if (tag != null && tag !== binding.generation)
      throw new QAError(
        "Cleanup intent names a different inode generation tag.",
      );
    if (temporary && tag == null) {
      tag = upgradeIntent(
        store,
        path,
        binding,
        intent,
        parents,
        present,
        staged,
        source.fd,
        holding.fd,
      );
    } else if (!present && !staged && !intent.parents) {
      throw new QAError(
        "The cleanup intent does not identify the parents of an absent fixture.",
      );
    }
    const verifyInode = (fd: number) => {
      if (tag == null) requireGeneration(fd, binding.generation);
      else bindGeneration(fd, tag);
    };
    const confirmed = !!info(done);
    const clear = (fd: number): "cleared" => {
      verifyInode(fd);
      const verify = () => {
        verifyParents();
        if (
          lookup(source.fd, sourceName) ||
          !ownedTree(holding.fd, holdingName, original) ||
          !equal(stamp(fs.fstatSync(fd)), original)
        ) {
          throw new QAError(
            "The original cleanup directory is no longer at its reserved location.",
          );
        }
      };
      if (confirmed) {
        verify();
        if (names(fdPath(fd)).length)
          throw new QAError("A confirmed cleanup directory gained entries.");
      } else tree.drain(fd, verify);
      verifyInode(fd);
      verify();
      return "cleared";
    };
    if (!temporary) {
      if (staged || !present)
        throw new QAError("A retained named sandbox was moved or removed.");
      outcome = "retained";
    } else if (present) {
      if (staged)
        throw new QAError(
          "Both the original and staged fixture paths are occupied.",
        );
      if (confirmed)
        throw new QAError("A confirmed cleanup path became occupied.");
      if (!fixture)
        throw new QAError(
          "The live cleanup target needs exact fixture verification.",
        );
      using inode = directory(sourceName, source.fd, original);
      verifyInode(inode.fd);
      const unlock = fixture.commandLock();
      try {
        fixture.reconcileBinding(
          readJson<Reservation>(reservation.paths[fixture.slug]),
        );
        fixture.qa.record = recorder;
        await fixture.qa.assertStopped();
        verifyParents();
        if (!ownedTree(source.fd, sourceName, original))
          throw new QAError(
            "The original directory was moved before quarantine.",
          );
        io.renameNew(sourceName, holdingName, source.fd, holding.fd);
      } finally {
        unlock();
      }
      io.sync(source.fd);
      io.sync(holding.fd);
      outcome = clear(inode.fd);
    } else if (staged) {
      using inode = directory(holdingName, holding.fd, original);
      outcome = clear(inode.fd);
    } else {
      if (lookup(source.fd, sourceName) || lookup(holding.fd, holdingName)) {
        throw new QAError(
          "An absent cleanup path was repopulated during verification.",
        );
      }
      io.sync(source.fd);
      io.sync(holding.fd);
      outcome = "already-absent";
    }
    verifyParents();
    if (
      outcome === "cleared" &&
      (lookup(source.fd, sourceName) ||
        !ownedTree(holding.fd, holdingName, original))
    ) {
      throw new QAError("Cleanup location changed before confirmation.");
    }
  } catch (error) {
    if (!info(unresolved)) {
      try {
        store.put(
          unresolved,
          {
            generation: binding.generation,
            reason: message(error).slice(0, 1000),
            timestamp: now(),
          },
          binding.run,
          true,
        );
      } catch (recordError) {
        throw new QAError(
          `${message(error)}. Could not persist unresolved cleanup evidence: ${message(recordError)}`,
          { cause: error },
        );
      }
    }
    throw error;
  }
  if (!info(done)) {
    const reusable =
      outcome === "cleared" && holdingPath === join(base, ".hive-qa-cleanup");
    store.put(
      done,
      {
        ...binding,
        outcome,
        reusable,
        holding_identity: parents.holding,
        timestamp: now(),
      },
      binding.run,
      true,
    );
  } else if (!matches(binding, readJson(done))) {
    throw new QAError("Cleanup confirmation belongs to a different fixture.");
  }
}
