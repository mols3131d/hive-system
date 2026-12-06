import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  EXTRA,
  type Fixtures,
  ProductFailure,
  type Target,
} from "./fixture.ts";
import type { Capture } from "./sandbox.ts";
import { SEED } from "./sandbox.ts";
import {
  digest,
  encode,
  equal,
  hash,
  identifier,
  QAError,
  type Store,
} from "./store.ts";

const CATALOG = join(import.meta.dirname, "catalog.toml");
const assertions = {
  saved: ["saved issue and artifact identity", "other target issue refused"],
  partial: ["Issue and Artifact selections unchanged by partial override"],
  restart: [
    "verified stop",
    "stale endpoint rejected",
    "identity and snapshot preserved",
  ],
  denied: [
    "approval refusal",
    "Drone Issue write refused",
    "both targets unchanged",
  ],
  wrong_target: ["target refusal", "both targets unchanged"],
  issue_replay: [
    "new receipt",
    "same result and commit on replay",
    "read confirmed revision",
  ],
  artifact_replay: [
    "new receipt",
    "same result and commit on replay",
    "read confirmed revision",
  ],
};
type Action = keyof typeof assertions;
interface Definition {
  version: number;
  action: Action;
  targets: Target[];
  variants?: string[];
  requires_approval?: boolean;
  timeout_seconds?: number;
}
interface Catalog {
  version: number;
  fixture: string;
  cases: Record<string, Definition>;
  suites: Record<string, string[]>;
}
export interface Case extends Definition {
  case: string;
  variant: string;
  definition_sha256: string;
  assertions: string[];
  timeout_seconds: number;
}

function require(expectation: unknown, reason: string): asserts expectation {
  if (!expectation) throw new ProductFailure(reason);
}

export class Cases {
  readonly fixtures: Fixtures;
  readonly store: Store;
  readonly run: string;
  readonly folder: string;

  constructor(
    fixtures: Fixtures,
    record: Capture,
    store: Store,
    run: string,
    folder: string,
  ) {
    this.fixtures = fixtures;
    this.store = store;
    this.run = run;
    this.folder = folder;
    for (const fixture of Object.values(fixtures)) {
      fixture.recorder = record;
      fixture.qa.record = record;
    }
  }

  private fixture(target: string) {
    const fixture = this.fixtures[target as Target];
    if (!fixture)
      throw new QAError(`The run has no fixture for target ${target}.`);
    return fixture;
  }

  async saved(variant: string) {
    const fixture = this.fixture(variant);
    const scope = fixture.qa.fixture;
    const issue = await fixture.cli("issue-saved", ["issue", "show", "#1"]);
    const artifact = await fixture.cli("artifact-saved", [
      "artifact",
      "show",
      scope.artifact,
      "--scope",
      `area:${scope.area}`,
    ]);
    const listed = await fixture.cli("artifacts-saved", [
      "artifact",
      "list",
      "--scope",
      `area:${scope.area}`,
    ]);
    require(issue.data.issue.id ===
      scope.issue, "Saved scope selected the wrong Issue.");
    require(JSON.stringify(artifact.data).includes(
      scope.artifact,
    ), "Saved scope selected the wrong Artifact.");
    require(JSON.stringify(listed.data).includes(
      scope.artifact,
    ), "Saved scope Artifacts omitted the fixture record.");
    const other = this.fixture(variant === "a" ? "b" : "a");
    const refusal = await fixture.cli(
      "other-issue",
      ["issue", "show", other.qa.fixture.issue],
      { expected: 3 },
    );
    require(refusal.error.code ===
      "NOT_FOUND", "A/B Issue scope was not isolated.");
  }

  async partial() {
    const fixture = this.fixture("a");
    const scope = fixture.qa.fixture;
    for (const [name, args] of [
      ["issue", ["issue", "show", "#1"]],
      [
        "artifact",
        ["artifact", "show", scope.artifact, "--scope", `area:${scope.area}`],
      ],
    ] as const) {
      const original = await fixture.cli(`${name}-saved`, [...args]);
      const partial = await fixture.cli(`${name}-partial`, [
        ...args,
        "--database",
        "db",
      ]);
      require(equal(
        original.data,
        partial.data,
      ), `${name}: partial override changed the selected record.`);
    }
  }

  async restart() {
    const fixture = this.fixture("a");
    const first = await fixture.qa.status();
    const reader = fixture.qa.reader();
    const unlock = fixture.commandLock();
    try {
      const stopped = await fixture.qa.stop();
      const stale = await fixture.cli(
        "stale-runtime",
        ["workspace", "status"],
        { credentials: reader, explicit: true, expected: 7 },
      );
      await fixture.start();
      require(stopped.process_exit ===
        "pidfd_verified", "Runtime exit was not verified.");
      require([
        "AUTHORITY_UNVERIFIED",
        "IO_ERROR",
        "RUNTIME_UNAVAILABLE",
      ].includes(
        stale.error.code,
      ), "The stopped launch endpoint was not refused with a runtime error.");
    } finally {
      unlock();
    }
    const after = await fixture.qa.status();
    require(equal(
      first.hive.committed_identity,
      after.hive.committed_identity,
    ), "Restart changed committed workspace identity.");
    await fixture.cli("fresh-reader", ["issue", "show", "#1"]);
  }

  async refuse(mode: "wrong_target" | "denied") {
    const a = this.fixture("a");
    const b = this.fixture("b");
    const before = [
      await a.takeSnapshot(`before-${a.slug}`),
      await b.takeSnapshot(`before-${b.slug}`),
    ];
    const [args, intent] = a.writeArgs(
      "issue",
      randomUUID(),
      mode === "wrong_target",
    );
    this.store.put(
      join(this.folder, "write-intent.json"),
      { ...intent, purpose: mode },
      this.run,
    );
    const overrides = mode === "wrong_target" ? b.qa.target() : [];
    const result = await a.cli("write-rejected", [...args, ...overrides], {
      expected: null,
    });
    if (mode === "denied") {
      const role = await a.cli("drone-issue-rejected", ["--agent", ...args], {
        expected: 6,
      });
      require(role.error.code ===
        "UNAUTHORIZED", "Drone Issue creation did not return UNAUTHORIZED.");
    }
    const after = [
      await a.takeSnapshot(`after-${a.slug}`),
      await b.takeSnapshot(`after-${b.slug}`),
    ];
    require(result.observed_exit === 7 &&
      result.error?.code ===
        "AUTHORITY_UNVERIFIED", "Expected AUTHORITY_UNVERIFIED and exit 7.");
    require(before.every(
      (state) =>
        state.working.staged === "clean" && state.working.working === "clean",
    ), "The baseline lacked a clean, observed working set.");
    require(equal(
      before,
      after,
    ), "A/B records, commit or working state changed on rejection.");
  }

  async replay(kind: "issue" | "artifact") {
    const fixture = this.fixture("a");
    const [input, intent] = fixture.writeArgs(kind, randomUUID());
    const args = ["--agent", "--agent-role", "overlord", ...input];
    this.store.put(
      join(this.folder, "write-intent.json"),
      {
        ...intent,
        purpose: "replay",
        selector: kind === "issue" ? "#2" : null,
      },
      this.run,
    );
    const { data: first } = await fixture.cli(`${kind}-create`, args);
    const { data: again } = await fixture.cli(`${kind}-replay`, args);
    require(first.outcome === "confirmed" &&
      again.outcome ===
        "replayed", "Expected a confirmed write followed by a replay.");
    require(equal(first.result, again.result) &&
      first.confirmed_commit ===
        again.confirmed_commit, "Replay did not reuse the original result and confirmed commit.");
    if (kind === "issue") {
      const record = await fixture.cli("read-created", [
        "issue",
        "show",
        first.result.issue_id,
      ]);
      require(record.data.issue.revision ===
        first.result
          .issue_revision, "Confirmed Issue revision did not match the subsequent read.");
    } else {
      const record = await fixture.cli("read-created", [
        "artifact",
        "show",
        first.result.artifact_id,
        "--scope",
        `area:${intent.area_id}`,
      ]);
      require(JSON.stringify(record.data).includes(
        first.result.artifact_revision,
      ), "Confirmed Artifact revision did not match the subsequent read.");
    }
  }

  runAction(action: Action, variant: string): Promise<void> {
    switch (action) {
      case "saved":
        return this.saved(variant);
      case "partial":
        return this.partial();
      case "restart":
        return this.restart();
      case "denied":
      case "wrong_target":
        return this.refuse(action);
      case "issue_replay":
        return this.replay("issue");
      case "artifact_replay":
        return this.replay("artifact");
    }
  }
}

export function catalog(): [Catalog, string] {
  const bytes = fs.readFileSync(CATALOG);
  const value = parse(bytes.toString("utf8")) as unknown as Catalog;
  for (const [name, spec] of Object.entries(value.cases)) {
    identifier(name);
    const timeout = spec.timeout_seconds ?? 90;
    if (
      !Object.hasOwn(assertions, spec.action) ||
      !Array.isArray(spec.targets) ||
      !spec.targets.length ||
      spec.targets.some((target) => target !== "a" && target !== "b") ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > 300 ||
      Object.keys(spec).some(
        (key) =>
          ![
            "version",
            "action",
            "targets",
            "variants",
            "requires_approval",
            "timeout_seconds",
          ].includes(key),
      )
    ) {
      throw new QAError(`Invalid action or target in ${name}.`);
    }
  }
  return [value, hash(bytes)];
}

export function selection(
  data: Catalog,
  suite: string | null,
  requested?: string[],
): Case[] {
  const names = requested ?? (suite && data.suites[suite]);
  if (!names?.length || typeof names === "string")
    throw new QAError("Unknown or empty suite.");
  const seen = new Set<string>();
  return names.map((name) => {
    const colon = name.indexOf(":");
    const key = colon < 0 ? name : name.slice(0, colon);
    const variant = colon < 0 ? "default" : name.slice(colon + 1);
    const spec = Object.hasOwn(data.cases, key) ? data.cases[key] : undefined;
    if (!spec || !(spec.variants ?? ["default"]).includes(variant))
      throw new QAError(`Unknown case or variant: ${name}`);
    const token = `${key}:${variant}`;
    if (seen.has(token))
      throw new QAError(`Case was selected more than once: ${name}`);
    seen.add(token);
    return {
      ...spec,
      case: key,
      variant,
      definition_sha256: hash(encode(spec)),
      assertions: assertions[spec.action],
      timeout_seconds: spec.timeout_seconds ?? 90,
    };
  });
}

export function inputs() {
  return {
    fixture: "synthetic_scope_v1",
    base_seed_sha256: digest(SEED),
    extra_seed_sha256: digest(EXTRA),
    adapter_sha256: digest(join(import.meta.dirname, "sandbox.ts")),
    case_adapter_sha256: digest(import.meta.filename),
    fixture_adapter_sha256: digest(join(import.meta.dirname, "fixture.ts")),
  };
}
