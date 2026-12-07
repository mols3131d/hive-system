import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { info, names } from "../src/platform/files.ts";
import { json, makeHarness, read, runKey } from "./hive-qa-test-support.ts";

const { base, proof, invoke, background, folder } = makeHarness(
  "reservation-publication",
);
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
const capacity = (label: string, root: string) =>
  JSON.parse(invoke(label, ["evidence", "prune", "--preview"], { base: root }))
    .capacity;

function phaseRename(next: string, after: boolean) {
  return `
    const match = (source, target) => String(target).endsWith("/${phase}") &&
      JSON.parse(fs.readFileSync(source)).phase === ${JSON.stringify(next)};
    const rename = fs.renameSync;
    fs.renameSync = (source, target, ...args) => {
      if (match(source, target)) {
        if (${after}) rename(source, target, ...args);
        process.exit(75);
      }
      return rename(source, target, ...args);
    };
    const create = io.renameNew;
    io.renameNew = (source, target, ...args) => {
      if (match(source, target)) {
        if (${after}) create(source, target, ...args);
        process.exit(75);
      }
      return create(source, target, ...args);
    };
  `;
}

const repeated = setup("two-prepared-runs");
const stopped = [1, 2].map((attempt) =>
  runKey(
    invoke(`before-intent-${attempt}`, pair, {
      base: repeated,
      expected: 75,
      hook: phaseRename("publishing", false),
    }),
  ),
);
assert.deepEqual(claims(repeated), []);
assertNoFixture(repeated);
assert.ok(capacity("two-prepared-reserved", repeated).run_reserved > 760_000);
invoke("third-run-before-recovery", pair, { base: repeated, expected: 1 });
assert.match(
  read(join(proof, "third-run-before-recovery.stderr")),
  /capacity exhausted/,
);
const [first, second] = stopped;
invoke("initial-reconcile-interrupted", ["reconcile", first], {
  base: repeated,
  expected: 75,
  hook: `
    const rename = io.renameNew;
    io.renameNew = (source, target, ...args) => {
      if (String(target).endsWith("/result.json")) process.exit(75);
      return rename(source, target, ...args);
    };
  `,
});
const firstInterrupted = join(folder(first, repeated), "interrupted.json");
const firstRecord = read(firstInterrupted);
assertUnstartedReconcile("first-prepared", repeated, first, "prepared");
assert.equal(read(firstInterrupted), firstRecord);
assert.ok(!info(join(folder(second, repeated), "released.json")));
assert.ok(capacity("one-prepared-reserved", repeated).run_reserved > 380_000);
assertUnstartedReconcile("second-prepared", repeated, second, "prepared");
assert.equal(capacity("both-prepared-released", repeated).run_reserved, 0);
const admitted = runKey(
  invoke("third-run-after-recovery", ["run", "--case", "cli.scope.partial"], {
    base: repeated,
  }),
);
assert.equal(
  json(join(folder(admitted, repeated), "result.json")).state,
  "completed",
);

for (const file of ["manifest.json", phase, "budget.json", "run directory"]) {
  for (const after of [false, true]) {
    const label = `initial-${file.split(/[. ]/)[0]}-${after ? "after" : "before"}`;
    const root = setup(label);
    const runId = join(proof, `${label}.run-id`);
    invoke(label, pair, {
      base: root,
      expected: 75,
      hook: `
        const start = Store.prototype.startRun;
        Store.prototype.startRun = function(run, ...args) {
          fs.writeFileSync(${JSON.stringify(runId)}, run);
          return start.call(this, run, ...args);
        };
        const rename = io.renameNew;
        io.renameNew = (source, target, ...args) => {
          const match = ${JSON.stringify(file)} === "run directory"
            ? basename(dirname(target)) === "runs" && fs.statSync(source).isDirectory()
            : basename(target) === ${JSON.stringify(file)} && dirname(target).endsWith(".stage");
          if (match) {
            if (${after}) rename(source, target, ...args);
            process.exit(75);
          }
          return rename(source, target, ...args);
        };
      `,
    });
    const run = read(runId);
    assertNoFixture(root);
    assert.deepEqual(claims(root), []);
    if (file === "run directory" && after) {
      assert.ok(info(join(folder(run, root), "manifest.json")));
      assert.ok(info(join(folder(run, root), "budget.json")));
      assert.ok(capacity(`${label}-capacity`, root).run_reserved > 380_000);
      assertUnstartedReconcile(label, root, run, "prepared");
    } else {
      assert.ok(!info(folder(run, root)));
      const resultRoot = join(root, "hive-qa-results");
      const [stage] = names(resultRoot).filter((name) =>
        name.endsWith(".stage"),
      );
      assert.ok(stage);
      if (file !== "run directory")
        assert.equal(!!info(join(resultRoot, stage, file)), after);
      assert.equal(capacity(`${label}-capacity`, root).run_reserved, 0);
      invoke(`${label}-not-admitted`, ["reconcile", run], {
        base: root,
        expected: 1,
      });
    }
  }
}

const live = setup("prepared-owner-live");
const checkpoint = join(proof, "prepared-owner-run");
const stop = join(proof, "prepared-owner-stop");
const processOwner = background(
  "prepared-owner",
  pair,
  `
  const start = Store.prototype.startRun;
  Store.prototype.startRun = function(run, ...args) {
    start.call(this, run, ...args);
    fs.writeFileSync(${JSON.stringify(checkpoint)}, run);
    const until = Date.now() + 60_000;
    while (!fs.existsSync(${JSON.stringify(stop)}) && Date.now() < until) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    process.exit(75);
  };
`,
  live,
);
let liveRun: string;
try {
  const deadline = Date.now() + 15_000;
  while (!info(checkpoint) && Date.now() < deadline) await delay(25);
  liveRun = read(checkpoint);
  invoke("prepared-owner-preserved", ["reconcile", liveRun], {
    base: live,
    expected: 1,
  });
  assert.match(
    read(join(proof, "prepared-owner-preserved.stderr")),
    /original owner has stopped/,
  );
  assert.ok(!info(join(folder(liveRun, live), "released.json")));
} finally {
  fs.writeFileSync(stop, "");
  await processOwner.wait(75);
}
assertUnstartedReconcile("prepared-owner-exited", live, liveRun, "prepared");

const intentPublished = setup("intent-published");
const publishing = runKey(
  invoke("after-intent", pair, {
    base: intentPublished,
    expected: 75,
    hook: phaseRename("publishing", true),
  }),
);
assert.deepEqual(claims(intentPublished), []);
assertUnstartedReconcile("after-intent", intentPublished, publishing);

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
assert.equal(json(join(folder(blocked, small), phase)).phase, "prepared");
assert.ok(info(join(folder(blocked, small), "released.json")));
assertNoFixture(small);

function injectRename(slug: string, after: boolean) {
  return `
    const rename = io.renameNew;
    io.renameNew = (source, target, ...args) => {
      if (basename(dirname(target)) === "reservations" &&
          JSON.parse(fs.readFileSync(source)).slug === ${JSON.stringify(slug)}) {
        if (${after}) rename(source, target, ...args);
        process.exit(75);
      }
      return rename(source, target, ...args);
    };
  `;
}

function assertUnstartedReconcile(
  label: string,
  root: string,
  run: string,
  expectedPhase = "publishing",
) {
  const original = claims(root);
  const result = folder(run, root);
  assert.equal(json(join(result, phase)).phase, expectedPhase);
  assertNoFixture(root);
  assert.deepEqual(
    JSON.parse(
      invoke(`${label}-reconcile`, ["reconcile", run], { base: root }),
    ),
    [],
  );
  const released = join(result, "released.json");
  const receipt = read(released);
  const interruption = read(join(result, "interrupted.json"));
  assert.equal(json(released).reason, "execution-not-started");
  assert.equal(json(join(result, "interrupted.json")).state, "interrupted");
  assert.equal(json(join(result, "result.json")).reconciled, true);
  invoke(`${label}-repeat`, ["reconcile", run], { base: root });
  assert.equal(read(released), receipt);
  assert.equal(read(join(result, "interrupted.json")), interruption);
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
        const path = fs.readlinkSync("/proc/self/fd/" + fd);
        if (basename(dirname(path)) === "reservations" && basename(path).startsWith(".") &&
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
      if (basename(dirname(target)) === "reservations") process.exit(75);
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
const unverifiedRelease = join(recovery, "released.json");
const invalidRelease = '{"reason":"execution-not-started"}\n';
fs.writeFileSync(unverifiedRelease, invalidRelease);
const originalClaims = claims(retry);
const unreleasedReport = JSON.parse(
  invoke("unverified-release-report", ["report", pendingRelease, "--json"], {
    base: retry,
  }),
);
assert.equal(unreleasedReport.released, false);
assert.ok(unreleasedReport.capacity.run_reserved > 0);
invoke("unverified-release-reconcile", ["reconcile", pendingRelease], {
  base: retry,
  expected: 1,
});
assert.match(
  read(join(proof, "unverified-release-reconcile.stderr")),
  /Cannot verify the original release record/,
);
assert.equal(read(unverifiedRelease), invalidRelease);
assert.deepEqual(claims(retry), originalClaims);
invoke("unverified-release-slot-refused", pair, { base: retry, expected: 1 });
assert.match(
  read(join(proof, "unverified-release-slot-refused.stderr")),
  /unresolved reservation/,
);
assert.equal(read(unverifiedRelease), invalidRelease);
assert.deepEqual(claims(retry), originalClaims);
fs.unlinkSync(unverifiedRelease);
assertUnstartedReconcile("release-interrupted", retry, pendingRelease);

const readyToStart = setup("before-execution");
const stillPublishing = runKey(
  invoke("execution-phase-not-published", pair, {
    base: readyToStart,
    expected: 75,
    hook: phaseRename("execution", false),
  }),
);
assert.equal(claims(readyToStart).length, 2);
assertUnstartedReconcile("before-execution", readyToStart, stillPublishing);
const uncertain = setup("execution-may-have-started");
const suspect = runKey(
  invoke("execution-phase-published", pair, {
    base: uncertain,
    expected: 75,
    hook: phaseRename("execution", true),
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
