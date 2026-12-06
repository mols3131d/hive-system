import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { digest, files, info, names } from "../../scripts/hive_qa/store.ts";
import { json, makeHarness, read, runKey } from "./hive-qa-test-support.ts";

const { base, invoke, background, folder, proof } =
  makeHarness("reuse-acceptance");
const partial = ["run", "--case", "cli.scope.partial"];
const anchorNames = (base: string) =>
  names(join(base, ".hive-qa-cleanup")).filter((name) =>
    name.startsWith(".cleanup-"),
  );

function createBase(label: string) {
  const path = join(base, label);
  fs.mkdirSync(path, { mode: 0o700 });
  return path;
}

function inventory(path: string) {
  return Array.from(files(path)).map((file) => {
    const entry = fs.lstatSync(file);
    return {
      path: file.slice(path.length + 1),
      inode: entry.ino,
      size: entry.size,
      sha256: digest(file),
    };
  });
}

function steady() {
  const selected = createBase("steady");
  const observations = [];
  for (let index = 1; index <= 4; index++) {
    const run = runKey(invoke(`repeat-${index}`, partial, { base: selected }));
    const path = folder(run, selected);
    const record = json(join(path, "cleanup/a.json"));
    const anchor = fs.lstatSync(record.quarantine);
    assert.ok(
      info(join(path, "released.json")) &&
        record.reusable &&
        record.outcome === "cleared",
    );
    assert.equal(anchorNames(selected).length, 1);
    assert.equal(names(record.quarantine).length, 0);
    assert.equal(names(join(selected, "hive-qa-sandboxes")).length, 0);
    observations.push({
      run,
      path: record.quarantine,
      inode: anchor.ino,
      blocks: anchor.blocks,
      generation: record.generation,
      workspace: record.workspace_id,
    });
  }
  assert.equal(new Set(observations.map((row) => row.inode)).size, 1);
  assert.equal(new Set(observations.map((row) => row.blocks)).size, 1);
  assert.equal(new Set(observations.map((row) => row.generation)).size, 4);
  assert.equal(new Set(observations.map((row) => row.workspace)).size, 4);
  fs.writeFileSync(
    join(proof, "steady.json"),
    JSON.stringify(observations, null, 2),
  );
}

async function overlapping() {
  const selected = createBase("concurrent");
  const checkpoint = join(proof, "first-active");
  const done = join(proof, "continue-first");
  const first = background(
    "overlap-first",
    partial,
    `
    const execute = caseExecution.execute;
    caseExecution.execute = async (...args) => {
      fs.writeFileSync(${JSON.stringify(checkpoint)}, "");
      const end = Date.now() + 60_000;
      while (!fs.existsSync(${JSON.stringify(done)})) {
        if (Date.now() > end) throw new Error("Concurrent fixture timed out.");
        await delay(25);
      }
      return execute(...args);
    };
  `,
    selected,
  );
  let second: string;
  try {
    const deadline = Date.now() + 90_000;
    while (
      !info(checkpoint) &&
      first.child.exitCode === null &&
      Date.now() < deadline
    )
      await delay(50);
    assert.ok(info(checkpoint));
    second = runKey(invoke("overlap-second", partial, { base: selected }));
  } finally {
    fs.writeFileSync(done, "");
    await first.wait();
  }
  const a = json(
    join(folder(runKey(read(first.output)), selected), "cleanup/a.json"),
  );
  const b = json(join(folder(second, selected), "cleanup/a.json"));
  assert.notDeepEqual(a.directory_identity, b.directory_identity);
  assert.notEqual(a.workspace_id, b.workspace_id);
  assert.equal(anchorNames(selected).length, 2);
  const again = runKey(
    invoke("serial-after-overlap", partial, { base: selected }),
  );
  const after = json(join(folder(again, selected), "cleanup/a.json"));
  assert.ok(
    [a, b].some(
      (record) => record.directory_identity[1] === after.directory_identity[1],
    ),
  );
  assert.equal(anchorNames(selected).length, 2);
}

// Recreate the f4e9680 on-disk layout at its quarantine-rename boundary.
// Product state and stop evidence come from the installed Hive CLI in this run.
const legacy = `
  const put = Store.prototype.put;
  Store.prototype.put = function(path, value, ...args) {
    if (basename(path) !== "a.intent.json") return put.call(this, path, value, ...args);
    const { parents, inode_tag, ...old } = value;
    old.quarantine = join(dirname(old.root), basename(old.quarantine));
    const fd = fs.openSync(old.root, "r");
    try {
      removeTag(fd, "user.hive_qa_cleanup_generation");
      io.sync(fd);
    } finally { fs.closeSync(fd); }
    put.call(this, path, old, ...args);
    io.renameNew(old.root, old.quarantine);
    process.exit(79);
  };
`;

function legacyFixture(label: string) {
  const selected = createBase(label);
  const run = runKey(
    invoke(`${label}-quarantine-crash`, partial, {
      base: selected,
      expected: 79,
      hook: legacy,
    }),
  );
  const root = folder(run, selected);
  const intent = join(root, "cleanup/a.intent.json");
  const record = json(intent);
  assert.ok(!("inode_tag" in record) && !("parents" in record));
  assert.equal(dirname(record.quarantine), join(selected, "hive-qa-sandboxes"));
  assert.ok(
    info(join(record.quarantine, ".managed-qa.json")) && !info(record.root),
  );
  return { selected, run, root, intent, anchor: record.quarantine as string };
}

function legacyDrain() {
  const { selected, run, root, intent, anchor } =
    legacyFixture("legacy-drained");
  invoke("legacy-drained-before-confirmation", ["reconcile", run], {
    base: selected,
    expected: 78,
    hook: `
    const drain = tree.drain;
    tree.drain = (fd, verify) => {
      const path = fs.readlinkSync('/proc/self/fd/' + fd);
      drain(fd, verify);
      if (basename(path).startsWith('.cleanup-')) process.exit(78);
    };
  `,
  });
  const binding = json(join(root, "cleanup/a.binding.json"));
  assert.equal(binding.intent_sha256, digest(intent));
  assert.equal(binding.parents.holding[1], fs.lstatSync(dirname(anchor)).ino);
  assert.ok(!names(anchor).length && !info(join(root, "released.json")));
  invoke("legacy-resume-with-durable-binding", ["reconcile", run], {
    base: selected,
  });
  assert.equal(json(join(root, "cleanup/a.json")).outcome, "cleared");
  assert.ok(!names(anchor).length && info(join(root, "released.json")));
}

function legacyBindingDurability() {
  const { selected, run, root, anchor, intent } =
    legacyFixture("legacy-publish");
  const bindingPath = join(root, "cleanup/a.binding.json");
  const reservations = join(selected, "hive-qa-results/reservations");
  const [reservation] = names(reservations).filter((name) =>
    name.endsWith(".json"),
  );
  const reservationHash = digest(join(reservations, reservation));
  const intentHash = digest(intent);
  const before = inventory(anchor);
  invoke("legacy-binding-renamed-before-parent-sync", ["reconcile", run], {
    base: selected,
    expected: 77,
    hook: `
    const rename = io.renameNew;
    io.renameNew = (...args) => {
      rename(...args);
      if (basename(args[1]) === "a.binding.json") process.exit(77);
    };
  `,
  });
  const bindingHash = digest(bindingPath);
  assert.equal(json(bindingPath).intent_sha256, intentHash);
  assert.deepEqual(inventory(anchor), before);
  assert.ok(!info(join(root, "released.json")));
  for (const [label, path] of [
    ["file", bindingPath],
    ["parent", dirname(bindingPath)],
  ]) {
    const name = `legacy-binding-${label}-sync-eio`;
    invoke(name, ["reconcile", run], {
      base: selected,
      expected: 1,
      hook: `
      const sync = io.sync;
      io.sync = (fd) => {
        if (fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(path)}) {
          io.sync = sync;
          throw Object.assign(new Error("injected ${label} fsync EIO"), {code: "EIO"});
        }
        sync(fd);
      };
    `,
    });
    const after = inventory(anchor);
    assert.deepEqual(after, before);
    assert.equal(digest(intent), intentHash);
    assert.equal(digest(bindingPath), bindingHash);
    assert.equal(digest(join(reservations, reservation)), reservationHash);
    assert.ok(
      !info(join(root, "cleanup/a.json")) && !info(join(root, "released.json")),
    );
    assert.match(
      read(join(proof, `${name}.stderr`)),
      new RegExp(
        `Legacy cleanup binding durability is unresolved: injected ${label} fsync EIO`,
      ),
    );
    assert.match(
      json(join(root, "cleanup/a.unresolved.json")).reason,
      /fsync EIO/,
    );
    fs.writeFileSync(
      join(proof, `${name}.inventory.json`),
      JSON.stringify({ before, after }),
    );
  }
  invoke("legacy-binding-retry-after-eio", ["reconcile", run], {
    base: selected,
  });
  assert.equal(json(join(root, "cleanup/a.json")).outcome, "cleared");
  assert.equal(digest(intent), intentHash);
  assert.equal(digest(bindingPath), bindingHash);
  assert.ok(!names(anchor).length && info(join(root, "released.json")));
}

function legacyProtection(missing: "marker" | "anchor") {
  const { selected, run, root, anchor } = legacyFixture(`unproven-${missing}`);
  const preserved = join(selected, "preserved");
  if (missing === "marker")
    fs.renameSync(join(anchor, ".managed-qa.json"), preserved);
  else fs.renameSync(anchor, preserved);
  const retained = missing === "marker" ? anchor : preserved;
  const before = inventory(retained);
  invoke(`missing-${missing}-preserved`, ["reconcile", run], {
    base: selected,
    expected: 1,
  });
  assert.deepEqual(inventory(retained), before);
  assert.ok(
    !info(join(root, "cleanup/a.binding.json")) &&
      !info(join(root, "cleanup/a.json")) &&
      !info(join(root, "released.json")) &&
      info(join(root, "cleanup/a.unresolved.json")),
  );
}

steady();
await overlapping();
legacyDrain();
legacyBindingDurability();
legacyProtection("marker");
legacyProtection("anchor");
console.log("Steady-state reuse and legacy recovery accepted.");
