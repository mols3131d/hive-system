import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { info, names } from "../../scripts/hive_qa/store.ts";
import { json, makeHarness, read, runKey } from "./hive-qa-test-support.ts";

const { base, proof, invoke, folder } = makeHarness("reservation-publication");
const a = "managed-alpha";
const b = "managed-beta";
const pair = [
  "run",
  "--suite",
  "smoke",
  "--slot",
  `a=${a}`,
  "--slot",
  `b=${b}`,
];
const one = (slot: string) => [
  "run",
  "--case",
  "cli.scope.partial",
  "--slot",
  `a=${slot}`,
];
const phase = "reservation-publication.json";
const setup = (name: string) => {
  const root = join(base, name);
  fs.mkdirSync(root, { mode: 0o700 });
  return root;
};
const reservations = (root: string) =>
  join(root, "hive-qa-results/reservations");
const claims = (root: string) =>
  names(reservations(root))
    .filter((name) => !name.startsWith(".") && name.endsWith(".json"))
    .map((name) => json(join(reservations(root), name)))
    .sort((left, right) => left.slug.localeCompare(right.slug));
const assertNoFixture = (root: string) =>
  assert.ok(!info(join(root, "hive-qa-sandboxes")));

const small = setup("220-bytes");
const blocked = runKey(
  invoke("logical-preflight", pair, {
    base: small,
    expected: 1,
    hook: `
      const start = Store.prototype.startRun;
      Store.prototype.startRun = function(...args) {
        const result = start.apply(this, args);
        const capacity = this.capacity();
        if (capacity.effective.capacity_bytes !== 1048576)
          throw new Error("Use the 1 MiB policy for reservation testing.");
        const bytes = capacity.effective.capacity_bytes - capacity.used -
          capacity.run_reserved - capacity.retention_reserved - 220;
        fs.writeFileSync(join(this.root, "synthetic-fill"), Buffer.alloc(bytes));
        return result;
      };
    `,
  }),
);
assert.match(
  read(join(proof, "logical-preflight.stderr")),
  /capacity exhausted/,
);
assert.deepEqual(claims(small), []);
assert.equal(
  json(join(folder(blocked, small), "result.json")).state,
  "blocked",
);
assert.ok(!info(join(folder(blocked, small), phase)));
assert.ok(info(join(folder(blocked, small), "released.json")));
assertNoFixture(small);

function injectRename(slug: string, after: boolean) {
  return `
    const rename = io.renameNew;
    io.renameNew = (source, target, ...args) => {
      if (String(target).includes("/reservations/") &&
          JSON.parse(fs.readFileSync(source)).slug === ${JSON.stringify(slug)}) {
        if (${after}) rename(source, target, ...args);
        process.exit(75);
      }
      return rename(source, target, ...args);
    };
  `;
}

function assertUnstartedReconcile(label: string, root: string, run: string) {
  const original = claims(root);
  const result = folder(run, root);
  assert.equal(json(join(result, phase)).phase, "publishing");
  assertNoFixture(root);
  assert.deepEqual(
    JSON.parse(
      invoke(`${label}-reconcile`, ["reconcile", run], { base: root }),
    ),
    [],
  );
  const released = join(result, "released.json");
  const receipt = read(released);
  assert.equal(json(released).reason, "execution-not-started");
  assert.equal(json(join(result, "interrupted.json")).state, "interrupted");
  assert.equal(json(join(result, "result.json")).reconciled, true);
  invoke(`${label}-repeat`, ["reconcile", run], { base: root });
  assert.equal(read(released), receipt);
  assert.deepEqual(claims(root), original);
  assertNoFixture(root);
}

for (const [slot, target] of [
  [a, "a"],
  [b, "b"],
] as const) {
  for (const after of [false, true]) {
    const label = `crash-${target}-${after ? "after" : "before"}`;
    const root = setup(label);
    const run = runKey(
      invoke(label, pair, {
        base: root,
        expected: 75,
        hook: injectRename(slot, after),
      }),
    );
    const expected = [a, b].slice(0, (target === "b" ? 1 : 0) + Number(after));
    assert.deepEqual(
      claims(root).map((claim) => claim.slug),
      expected,
    );
    assertUnstartedReconcile(label, root, run);
  }

  const label = `enospc-${target}`;
  const root = setup(label);
  const run = runKey(
    invoke(label, pair, {
      base: root,
      expected: 1,
      hook: `
      const write = io.write;
      io.write = (fd, buffer, offset, length) => {
        if (fs.readlinkSync("/proc/self/fd/" + fd).includes("/reservations/.") &&
            JSON.parse(buffer).slug === ${JSON.stringify(slot)}) {
          if (offset === 0) return write(fd, buffer, offset, 41);
          throw Object.assign(new Error("injected reservation ENOSPC"), { code: "ENOSPC" });
        }
        return write(fd, buffer, offset, length);
      };
    `,
    }),
  );
  assert.match(
    read(join(proof, `${label}.stderr`)),
    /injected reservation ENOSPC/,
  );
  assert.equal(
    json(join(folder(run, root), "interrupted.json")).state,
    "interrupted",
  );
  assert.deepEqual(
    claims(root).map((claim) => claim.slug),
    target === "a" ? [] : [a],
  );
  const stages = names(reservations(root)).filter((name) =>
    name.endsWith(".stage"),
  );
  assert.equal(stages.length, 1);
  const stage = join(reservations(root), stages[0]);
  assert.equal(fs.statSync(stage).size, 41);
  assertUnstartedReconcile(label, root, run);
  assert.equal(fs.statSync(stage).size, 41);
}

const conflict = setup("competing");
const original = runKey(
  invoke("competing-partial-a", pair, {
    base: conflict,
    expected: 75,
    hook: injectRename(a, true),
  }),
);
const competitor = runKey(
  invoke("competing-owner-b", one(b), {
    base: conflict,
    expected: 75,
    hook: injectRename(b, true),
  }),
);
assert.deepEqual(
  claims(conflict).map((claim) => claim.run),
  [original, competitor],
);
assertUnstartedReconcile("competing-original", conflict, original);
assert.ok(!info(join(folder(competitor, conflict), "released.json")));
invoke("competing-b-still-locked", one(b), { base: conflict, expected: 1 });
assert.match(
  read(join(proof, "competing-b-still-locked.stderr")),
  /unresolved reservation/,
);
const reused = runKey(
  invoke("competing-reuse-a", one(a), {
    base: conflict,
    expected: 75,
    hook: `
    const rename = fs.renameSync;
    fs.renameSync = (source, target, ...args) => {
      rename(source, target, ...args);
      if (String(target).includes("/reservations/")) process.exit(75);
    };
  `,
  }),
);
assert.deepEqual(
  claims(conflict).map((claim) => claim.run),
  [reused, competitor],
);
invoke("competing-repeat-original", ["reconcile", original], {
  base: conflict,
});
assert.deepEqual(
  claims(conflict).map((claim) => claim.run),
  [reused, competitor],
);

const retry = setup("release-interrupted");
const pendingRelease = runKey(
  invoke("release-interrupted-run", pair, {
    base: retry,
    expected: 75,
    hook: injectRename(a, true),
  }),
);
const recovery = folder(pendingRelease, retry);
const publication = join(recovery, phase);
const originalPhase = read(publication);
const wrongOwner = JSON.parse(originalPhase);
wrongOwner.owner.ticks += 1;
fs.writeFileSync(publication, JSON.stringify(wrongOwner));
invoke("owner-mismatch-preserved", ["reconcile", pendingRelease], {
  base: retry,
  expected: 1,
});
assert.match(
  read(join(proof, "owner-mismatch-preserved.stderr")),
  /original run and owner/,
);
assert.ok(!info(join(recovery, "released.json")));
fs.writeFileSync(publication, originalPhase);
invoke("release-interrupted-before-publish", ["reconcile", pendingRelease], {
  base: retry,
  expected: 75,
  hook: `
    const rename = io.renameNew;
    io.renameNew = (source, target, ...args) => {
      if (String(target).endsWith("/released.json")) process.exit(75);
      return rename(source, target, ...args);
    };
  `,
});
assert.ok(
  info(join(recovery, "result.json")) && !info(join(recovery, "released.json")),
);
assertUnstartedReconcile("release-interrupted", retry, pendingRelease);

const uncertain = setup("execution-may-have-started");
const suspect = runKey(
  invoke("execution-phase-published", pair, {
    base: uncertain,
    expected: 75,
    hook: `
    const rename = fs.renameSync;
    fs.renameSync = (source, target, ...args) => {
      rename(source, target, ...args);
      if (String(target).endsWith("/${phase}")) process.exit(75);
    };
  `,
  }),
);
assert.equal(json(join(folder(suspect, uncertain), phase)).phase, "execution");
invoke("execution-phase-preserved", ["reconcile", suspect], {
  base: uncertain,
  expected: 1,
});
assert.ok(!info(join(folder(suspect, uncertain), "released.json")));
assert.deepEqual(
  claims(uncertain).map((claim) => claim.run),
  [suspect, suspect],
);

console.log("A/B reservation publication and unstarted reconciliation passed.");
