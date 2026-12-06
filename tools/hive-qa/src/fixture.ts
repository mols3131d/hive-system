import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  type CaseTarget,
  ProductFailure,
  type Target,
  type WriteIntent,
} from "./cases/cases.ts";
import {
  acquireLock,
  canonical,
  digest,
  encode,
  equal,
  hash,
  type Identity,
  identity,
  info,
  key,
  privateDir,
  publish,
  readJson,
} from "./files.ts";
import { errorCode, message } from "./linux.ts";
import { createManagedSlot } from "./reuse.ts";
import { type Capture, type Product, QAError } from "./runtime.ts";
import { boot, readSettings, Sandbox, SHA, seed, slug } from "./sandbox.ts";
import { RESERVATION_PUBLICATION, type Store, type Tools } from "./store.ts";

export const EXTRA = join(
  import.meta.dirname,
  "../fixtures/qa-synthetic-scope.sql",
);
export const ACTOR = "synthetic-hive-qa";
export type Slots = Partial<Record<Target, string>>;
export type Fixtures = Partial<Record<Target, Fixture>>;

export function uuid7(): string {
  const value = randomBytes(16);
  value.writeUIntBE(Date.now(), 0, 6);
  value[6] = (value[6] & 0x0f) | 0x70;
  value[8] = (value[8] & 0x3f) | 0x80;
  const text = value.toString("hex");
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}

function fixtureIds(): Record<string, string> {
  return Object.fromEntries(
    [
      "area",
      "project",
      "revision",
      "other_area",
      "other_revision",
      "issue",
      "issue_revision",
      "artifact",
      "artifact_revision",
    ].map((name) => [name, uuid7()]),
  );
}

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

function slotKey(base: string, slot: string): string {
  return hash(
    `${fs.readFileSync("/etc/machine-id", "utf8").trim()}\0${base}\0${slot}`,
  );
}

interface Scope {
  workspace_id: string | null;
  workspace_root: string;
  records: Record<string, string>;
}
export interface Reservation {
  run: string;
  slug: string;
  phase: "reserved" | "bound";
  owner?: ReturnType<typeof ownerIdentity>;
  scope?: Scope;
  generation?: string;
  directory_identity?: Identity;
}

interface Publication {
  schema: 1;
  base: string;
  run: string;
  slots: Slots;
  owner: ReturnType<typeof ownerIdentity>;
  phase: "prepared" | "publishing" | "execution";
}

export class Reservations {
  readonly store: Store;
  readonly base: string;
  readonly slots: Slots;
  readonly run: string;
  readonly paths: Record<string, string>;
  readonly publication: string;

  constructor(store: Store, base: string, slots: Slots, run: string) {
    this.store = store;
    this.base = base;
    this.slots = slots;
    this.run = run;
    this.publication = join(store.runs, run, RESERVATION_PUBLICATION);
    this.paths = Object.fromEntries(
      Object.values(slots).map((slot) => [
        slot,
        join(store.reservations, `${slotKey(base, slot)}.json`),
      ]),
    );
  }

  acquire(): () => void {
    const locks: (() => void)[] = [];
    const close = () => {
      for (const unlock of locks.reverse()) unlock();
    };
    try {
      for (const [slot, path] of Object.entries(this.paths).sort(
        ([, a], [, b]) => a.localeCompare(b),
      )) {
        try {
          locks.push(
            acquireLock(path.replace(/\.json$/, ".lock"), true, false),
          );
        } catch (error) {
          if (errorCode(error) !== "EAGAIN") throw error;
          const record = info(path) ? readJson<Reservation>(path) : undefined;
          throw new QAError(
            `Slot ${slot} is locked by ${record?.run ?? "an owner publishing its reservation"}.`,
          );
        }
      }
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  private record(slug: string, owner: Publication["owner"]): Reservation {
    return { slug, run: this.run, phase: "reserved", owner };
  }

  private publicationRecord(
    { boot, pid, ticks }: Publication["owner"],
    phase: Publication["phase"],
  ): Publication {
    return {
      schema: 1,
      base: this.base,
      run: this.run,
      slots: this.slots,
      owner: { boot, pid, ticks },
      phase,
    };
  }

  initialPublication(owner: Publication["owner"]): Publication {
    return this.publicationRecord(owner, "prepared");
  }

  claim(): void {
    this.store.publishBatch(() => {
      const intent = this.publicationRecord(ownerIdentity(), "publishing");
      if (
        !equal(
          readJson(this.publication),
          this.initialPublication(intent.owner),
        )
      )
        throw new QAError("The initial reservation publication has changed.");
      const records = Object.entries(this.paths).map(([slug, path]) => {
        const current = info(path) ? readJson<Reservation>(path) : undefined;
        if (
          current &&
          !info(join(this.store.runs, current.run, "released.json"))
        )
          throw new QAError(
            `Slot ${slug} has an unresolved reservation for ${current.run}.`,
          );
        return {
          path,
          replace: !!current,
          bytes: encode(this.record(slug, intent.owner)),
        };
      });
      return {
        value: undefined,
        run: this.run,
        writes: [
          { path: this.publication, bytes: encode(intent), replace: true },
          ...records,
          // Fixture operations begin only after the last transition is durable.
          {
            path: this.publication,
            bytes: encode({ ...intent, phase: "execution" }),
            replace: true,
          },
        ],
      };
    });
  }

  requireClaims(): void {
    for (const [slug, path] of Object.entries(this.paths)) {
      const current = info(path) ? readJson<Reservation>(path) : undefined;
      if (current?.run !== this.run || current.slug !== slug)
        throw new QAError(
          `Slot ${slug} has no matching unresolved reservation.`,
        );
    }
  }

  verifyUnstarted(
    owner: Publication["owner"],
  ): "prepared" | "publishing" | false {
    if (!info(this.publication)) return false;
    const publication = readJson<Publication>(this.publication);
    if (!equal(publication, this.publicationRecord(owner, publication.phase)))
      throw new QAError(
        "Reservation publication does not match its original run and owner.",
      );
    if (publication.phase === "execution") return false;
    if (publication.phase !== "prepared" && publication.phase !== "publishing")
      throw new QAError("Reservation publication has an unknown phase.");
    for (const [slug, path] of Object.entries(this.paths)) {
      const current = info(path) ? readJson<Reservation>(path) : undefined;
      if (
        current &&
        (typeof current.run !== "string" ||
          current.slug !== slug ||
          (current.run === this.run &&
            (publication.phase === "prepared" ||
              !equal(current, this.record(slug, publication.owner)))))
      )
        throw new QAError(
          `Slot ${slug} no longer matches its unstarted reservation.`,
        );
    }
    return publication.phase;
  }

  bind(
    slug: string,
    scope: Scope,
    generation: string,
    directoryIdentity: Identity,
  ): void {
    const path = this.paths[slug];
    this.store.put(
      path,
      {
        ...readJson<Reservation>(path),
        phase: "bound",
        scope,
        generation,
        directory_identity: directoryIdentity,
      },
      this.run,
      true,
      true,
    );
  }
}

export class Fixture {
  readonly slug: string;
  readonly reservation: Reservations;
  readonly root: string;
  readonly generation: string;
  readonly qa: Sandbox;
  recorder: Capture;

  constructor(
    base: string,
    name: string,
    recorder: Capture,
    reservation: Reservations,
    existing = false,
  ) {
    this.slug = slug(name);
    this.reservation = reservation;
    const parent = privateDir(join(base, "hive-qa-sandboxes"), !existing);
    this.root = join(parent, this.slug);
    if (!info(this.root) && !existing)
      createManagedSlot(base, this.root, key(), reservation);
    privateDir(this.root);
    const marker = readJson(join(this.root, ".managed-qa.json"));
    if (
      marker.base !== base ||
      marker.slug !== name ||
      !equal(marker.directory_identity, identity(this.root))
    ) {
      throw new QAError("Managed fixture identity or canonical slot changed.");
    }
    this.generation = marker.generation;
    this.qa = new Sandbox(this.root, name, "managed", recorder, fixtureIds());
    this.recorder = recorder;
  }

  commandLock(): () => void {
    return acquireLock(join(this.root, ".hive-qa.lock"), true, false);
  }

  async prepare(tools: Tools): Promise<void> {
    const unlock = this.commandLock();
    try {
      if (this.qa.meta.phase === "empty") {
        this.bind();
        await this.qa.prepare(
          {
            sourceSha: tools.hive_source_sha,
            hiveBin: tools.hive,
            doltBin: tools.dolt,
          },
          readSettings(join(this.root, ".env")).HIVE_QA_WORK ?? "sample",
          seed(fs.readFileSync(EXTRA, "utf8"), this.qa.fixture),
        );
      }
      if (this.qa.meta.phase !== "stopped")
        throw new QAError(
          `Fixture ${this.slug} needs verified stop or recovery.`,
        );
      this.verify(tools);
      this.bind();
      await this.start();
    } finally {
      unlock();
    }
  }

  bind(): void {
    this.reservation.bind(
      this.slug,
      {
        workspace_id: this.qa.meta.workspace_id ?? null,
        workspace_root: this.qa.workspace,
        records: this.qa.fixture,
      },
      this.generation,
      identity(this.root),
    );
  }

  verify(tools: Partial<Tools>): void {
    this.qa.validatePaths();
    if (
      !equal(this.qa.meta.binary_sha256, {
        hive: tools.hive_sha256,
        dolt: tools.dolt_sha256,
      }) ||
      this.qa.meta.source_sha !== tools.hive_source_sha
    )
      throw new QAError("Installed fixture tools differ from the frozen plan.");
  }

  reconcileBinding(original: Reservation): void {
    if (
      original.generation !== this.generation ||
      !equal(original.directory_identity, identity(this.root)) ||
      original.scope?.workspace_id !== this.qa.meta.workspace_id ||
      !equal(original.scope?.records, this.qa.fixture)
    ) {
      throw new QAError(
        "The original fixture generation, records or workspace UUID changed.",
      );
    }
  }

  async start(): Promise<void> {
    const port = readSettings(join(this.root, ".env")).HIVE_QA_PORT;
    try {
      await this.qa.start(port);
    } catch (error) {
      if (
        port !== undefined ||
        !message(error).includes("The requested loopback port is unavailable.")
      )
        throw error;
      await this.qa.assertStopped();
      this.qa.save({ phase: "stopped" });
      await this.qa.start();
    }
  }

  async cli(
    step: string,
    args: (string | number)[],
    {
      credentials,
      explicit = false,
      expected = 0,
    }: {
      credentials?: NodeJS.ProcessEnv;
      explicit?: boolean;
      expected?: number | null;
    } = {},
  ): Promise<Product> {
    const target = explicit
      ? ["--workspace", this.qa.workspace, ...this.qa.target()]
      : [];
    const [code, stdout] = await this.recorder(
      step,
      [this.qa.hive, "--json", ...args, ...target].map(String),
      this.qa.work,
      this.qa.env,
      credentials ?? this.qa.reader(),
    );
    let result: Product;
    try {
      result = JSON.parse(stdout.toString("utf8"));
    } catch (error) {
      throw new QAError(
        `${step}: installed Hive returned no valid JSON (exit ${code}).`,
        { cause: error },
      );
    }
    if (
      expected !== null &&
      (code !== expected || result.ok !== (expected === 0))
    ) {
      throw new ProductFailure(
        `${step}: expected exit ${expected}, observed ${code} (${result.error?.code ?? code}).`,
      );
    }
    if (expected === null) result.observed_exit = code;
    return result;
  }

  forCase(record: Capture): CaseTarget {
    this.recorder = record;
    this.qa.record = record;
    return {
      slug: this.slug,
      records: { ...this.qa.fixture },
      cli: (step, args, expected) => this.cli(step, args, { expected }),
      targetArgs: () => this.qa.target(),
      takeSnapshot: (name) => this.takeSnapshot(name),
      writeArgs: (kind, request, allow) => this.writeArgs(kind, request, allow),
      restartAndProbe: () => this.restartAndProbe(),
      runtimeIdentity: async () =>
        (await this.qa.status()).hive.committed_identity,
    };
  }

  private async restartAndProbe() {
    const first = await this.qa.status();
    const reader = this.qa.reader();
    const unlock = this.commandLock();
    try {
      const stopped = await this.qa.stop();
      const stale = await this.cli("stale-runtime", ["workspace", "status"], {
        credentials: reader,
        explicit: true,
        expected: 7,
      });
      await this.start();
      return {
        committed: first.hive.committed_identity,
        stopped: stopped.process_exit,
        stale,
      };
    } finally {
      unlock();
    }
  }

  private async takeSnapshot(name: string) {
    const show = await this.cli(`${name}-issue`, [
      "issue",
      "show",
      this.qa.fixture.issue,
    ]);
    const artifacts = await this.cli(`${name}-artifacts`, [
      "artifact",
      "list",
      "--scope",
      `area:${this.qa.fixture.area}`,
    ]);
    const doctor = await this.cli(`${name}-doctor`, ["workspace", "doctor"], {
      explicit: true,
    });
    return {
      issue: show.data,
      artifacts: artifacts.data,
      committed: doctor.data.committed_identity,
      working: doctor.data.working_set,
    };
  }

  private writeArgs(
    kind: WriteIntent["kind"],
    request: string,
    allow = true,
  ): [(string | number)[], WriteIntent] {
    const scope = this.qa.fixture;
    const area = scope.area;
    const workspace = this.qa.meta.workspace_id;
    if (!workspace) throw new QAError("The fixture has no bound Workspace.");
    const title = `Synthetic QA created ${kind}`;
    const body = Buffer.from("# Synthetic QA\n\nFixture-only request.\n");
    const bodyHash = hash(body);
    const inputs = privateDir(join(this.root, "tmp/qa-inputs"), true);
    const bodyPath = join(inputs, `${request}.md`);
    publish(bodyPath, body);
    const artifact = kind === "artifact";
    const signature = artifact
      ? [
          1,
          "artifact.create",
          workspace,
          area,
          ACTOR,
          scope.revision,
          "report",
          title,
          bodyHash,
        ]
      : [1, "issue.create", workspace, area, ACTOR, "task", title, bodyHash];
    const fingerprint = hash(JSON.stringify(signature));
    const flags = artifact
      ? ["--kind", "report", "--if-match", `${area}=${scope.revision}`]
      : ["--type", "task"];
    const stamp = Date.now();
    const evidence = {
      version: 1,
      operation: `${kind}.create`,
      workspace_id: workspace,
      request_id: request,
      fingerprint,
      actor_ref: ACTOR,
      area_id: area,
      authorization_ref: "synthetic-fixture-approval",
      evidence_id: request,
      revision: "qa-v1",
      source_ref: "hive-qa-fixture",
      issuer_ref: ACTOR,
      valid_from: new Date(stamp - 60_000).toISOString(),
      expires_at: new Date(stamp + 3_600_000).toISOString(),
      withdrawn: false,
      ...(artifact ? { expected_area_revision: scope.revision } : {}),
    };
    const path = join(inputs, `${request}.json`);
    publish(path, encode({ decision: allow ? "allow" : "deny", evidence }));
    return [
      [
        kind,
        "create",
        "--area",
        area,
        "--actor",
        ACTOR,
        "--title",
        title,
        "--file",
        bodyPath,
        "--evidence-file",
        path,
        "--request-id",
        request,
        ...flags,
      ],
      {
        request_id: request,
        fingerprint,
        workspace_id: workspace,
        area_id: area,
        actor: ACTOR,
        generation: this.generation,
        kind,
        body_sha256: bodyHash,
      },
    ];
  }
}

export function toolPaths(
  tools: Partial<Tools>,
  configPath: string,
): Partial<Tools> {
  const result = { ...tools };
  for (const name of ["hive", "dolt"] as const) {
    const value = result[name];
    if (value && !isAbsolute(value)) {
      if (value.split("/").includes(".."))
        throw new QAError("Tool path must not contain traversal.");
      result[name] = join(dirname(configPath), value);
    }
  }
  return result;
}

export function verifyTools(tools: Partial<Tools>): Tools {
  if (
    ["hive", "hive_source_sha", "hive_sha256", "dolt", "dolt_sha256"].some(
      (name) => !tools[name as keyof Tools],
    )
  ) {
    throw new QAError(
      "Supply all five [tools] fields in the selected configuration.",
    );
  }
  const checked = { ...tools } as Tools;
  for (const name of ["hive", "dolt"] as const) {
    const path = canonical(checked[name]);
    if (!info(path)?.isFile() || digest(path) !== tools[`${name}_sha256`]) {
      throw new QAError(
        `Approved ${name} installation or SHA-256 did not match.`,
      );
    }
    fs.accessSync(path, fs.constants.X_OK);
  }
  if (!SHA.test(checked.hive_source_sha))
    throw new QAError("The installed Hive source must be a full commit SHA.");
  return checked;
}
