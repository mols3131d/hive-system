import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { constants } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { directory, ownedTree, tree } from "./directory.ts";
import { loopbackPort, message, QAError, unlinkAt } from "./linux.ts";
import {
  canonical,
  digest,
  equal,
  type Identity,
  identity,
  info,
  key,
  type Product,
  privateDir,
  publish,
  readJson,
  stamp,
  uid,
} from "./store.ts";

export const SEED = join(
  import.meta.dirname,
  "../../../tests/fixtures/workspace-scope.sql",
);
export const SHA = /^[0-9a-f]{40}$/;
export const boot = () =>
  fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const DEFAULT_RECORDS = {
  area: "01900000-0000-7000-8000-000000000002",
  project: "01900000-0000-7000-8000-000000000005",
  revision: "01900000-0000-7000-8000-000000000007",
};

type Phase =
  | "empty"
  | "initializing"
  | "stopped"
  | "starting"
  | "running"
  | "cleaning";
interface Origin {
  format: number;
  slug: string;
  root: string;
  identity: Identity;
  uid: number;
}
interface Metadata extends Origin {
  phase: Phase;
  work?: string;
  fixture?: Record<string, string>;
  source_sha?: string;
  workspace_id?: string;
  workspace_identity?: Identity;
  work_identity?: Identity;
  binary_sha256?: Record<"hive" | "dolt", string>;
  tool_versions?: Record<string, string>;
  area_id?: string;
  area_revision?: string;
  project_id?: string;
  port?: number;
  boot?: string;
  configured?: boolean;
  stop_verified?: boolean;
}

export type CommandResult = [number, Buffer, Buffer];
export type Capture = (
  name: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  credentials?: NodeJS.ProcessEnv,
) => Promise<CommandResult>;

export function slug(name: unknown): string {
  if (
    typeof name !== "string" ||
    name.length > 40 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
  ) {
    throw new QAError(
      "Expected a slug of up to 40 lowercase letters, digits and separating hyphens.",
    );
  }
  return name;
}

export function uuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value)
  ) {
    throw new QAError("Invalid fixture UUID.");
  }
  return value.toLowerCase();
}

export function platform(base: string): void {
  if (
    process.platform !== "linux" ||
    !fs
      .readFileSync("/proc/sys/kernel/osrelease", "utf8")
      .toLowerCase()
      .includes("wsl2")
  ) {
    throw new QAError("This runner requires WSL2.");
  }
  if (!["x64", "arm64"].includes(process.arch))
    throw new QAError("This runner requires 64-bit Ubuntu WSL2.");
  canonical(base);
  if (
    execFileSync("/usr/bin/findmnt", ["-n", "-o", "FSTYPE", "-T", base], {
      encoding: "utf8",
    }).trim() !== "ext4"
  ) {
    throw new QAError(
      "The workspaces root must be on the WSL Linux ext4 filesystem.",
    );
  }
}

function regular(path: string): string {
  canonical(path);
  if (!info(path)?.isFile())
    throw new QAError(`Expected a regular file: ${path}`);
  return path;
}

export function writeJson(path: string, value: unknown): void {
  publish(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), true);
}

export function readSettings(path: string): {
  HIVE_QA_WORK?: string;
  HIVE_QA_PORT?: number;
} {
  if (!info(path)) return {};
  if (fs.lstatSync(regular(path)).size > 4096)
    throw new QAError(".env exceeds 4096 bytes.");
  const settings: { HIVE_QA_WORK?: string; HIVE_QA_PORT?: number } = {};
  for (const line of fs.readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const separator = line.indexOf("=");
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (
      separator < 0 ||
      (name !== "HIVE_QA_WORK" && name !== "HIVE_QA_PORT") ||
      name in settings
    ) {
      throw new QAError(
        ".env permits only literal, nonduplicate HIVE_QA_WORK and HIVE_QA_PORT entries.",
      );
    }
    if (name === "HIVE_QA_WORK") settings[name] = slug(value);
    else {
      const port = Number(value);
      if (!/^[0-9]{4,5}$/.test(value) || port < 1024 || port > 65535) {
        throw new QAError(
          "HIVE_QA_PORT must be an integer from 1024 through 65535.",
        );
      }
      settings[name] = port;
    }
  }
  return settings;
}

export const seed = (sql: string, records: Record<string, string>) =>
  sql.replace(/\{([a-z_]+)\}/g, (_match, name: string) => uuid(records[name]));

const mutableEnv = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
] as const;

export class Sandbox {
  readonly root: string;
  readonly marker: string;
  readonly origin: Origin;
  readonly meta: Metadata;
  readonly fixture: Record<string, string>;
  readonly workspace: string;
  readonly env: Record<string, string>;
  readonly bin: string;
  readonly hive: string;
  readonly dolt: string;
  readonly evidence?: string;
  readonly log?: string;
  index = 0;
  work = "";
  record?: Capture;

  constructor(
    root: string,
    name: string,
    command: string,
    record?: Capture,
    fixture: Record<string, string> = DEFAULT_RECORDS,
  ) {
    this.root = root;
    this.marker = join(root, ".hive-qa.json");
    this.origin = {
      format: 1,
      slug: name,
      root,
      identity: identity(root),
      uid,
    };
    this.meta = info(this.marker)
      ? readJson<Metadata>(this.marker)
      : { ...this.origin, phase: "empty" };
    for (const [field, value] of Object.entries(this.origin)) {
      if (!equal(this.meta[field as keyof Origin], value))
        throw new QAError(
          "Sandbox metadata belongs to a different root or name.",
        );
    }
    this.record = record;
    this.fixture =
      this.meta.phase === "empty" ? fixture : (this.meta.fixture ?? fixture);
    if (!record) {
      this.evidence = privateDir(join(root, "evidence"), true);
      const timestamp = new Date()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d+Z$/, "Z");
      this.log = privateDir(
        join(this.evidence, `${timestamp}-${key().slice(0, 10)}-${command}`),
        true,
      );
      console.error(`Private evidence: ${this.log}`);
    }
    this.workspace = join(root, ".local/share/hive-qa/workspace");
    this.bin = join(root, "bin");
    this.hive = join(this.bin, "hive");
    this.dolt = join(this.bin, "dolt");
    this.env = {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, ".config"),
      XDG_DATA_HOME: join(root, ".local/share"),
      XDG_STATE_HOME: join(root, ".local/state"),
      XDG_CACHE_HOME: join(root, ".cache"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      TMPDIR: join(root, "tmp"),
      DOLT_ROOT_PATH: join(root, "home"),
      DOLT_DISABLE_VERSION_CHECKS: "true",
      DOLT_DISABLE_EVENT_FLUSH: "true",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PATH: `${this.bin}:/usr/bin:/bin`,
      LANG: "C.UTF-8",
    };
    if (this.meta.phase !== "empty")
      this.work = join(root, "workspaces", slug(this.meta.work));
  }

  save(updates: Partial<Metadata>): void {
    Object.assign(this.meta, updates);
    writeJson(this.marker, this.meta);
  }

  async invoke(
    name: string,
    args: (string | number)[],
    cwd = this.root,
    credentials?: NodeJS.ProcessEnv,
  ): Promise<CommandResult> {
    this.index += 1;
    const argv = args.map(String);
    canonical(cwd);
    if (this.record) return this.record(name, argv, cwd, this.env, credentials);
    if (!this.log)
      throw new QAError("The sandbox has no command evidence directory.");
    const prefix = join(
      this.log,
      `${String(this.index).padStart(2, "0")}-${name}`,
    );
    writeJson(`${prefix}.command.json`, { argv, cwd, environment: this.env });
    const stdout = fs.openSync(`${prefix}.stdout`, "wx", 0o600);
    let code = 126;
    try {
      const stderr = fs.openSync(`${prefix}.stderr`, "wx", 0o600);
      try {
        const result = spawnSync(argv[0], argv.slice(1), {
          cwd,
          env: { ...this.env, ...credentials },
          stdio: ["ignore", stdout, stderr],
        });
        if (result.error) fs.writeSync(stderr, `${message(result.error)}\n`);
        else
          code =
            result.status ??
            -(result.signal ? constants.signals[result.signal] : 0);
      } finally {
        fs.closeSync(stderr);
      }
    } finally {
      fs.closeSync(stdout);
    }
    fs.writeFileSync(`${prefix}.exit`, `${code}\n`);
    return [
      code,
      fs.readFileSync(`${prefix}.stdout`),
      fs.readFileSync(`${prefix}.stderr`),
    ];
  }

  async checked(
    name: string,
    argv: (string | number)[],
    cwd?: string,
    credentials?: NodeJS.ProcessEnv,
  ): Promise<string> {
    const [code, stdout, stderr] = await this.invoke(
      name,
      argv,
      cwd,
      credentials,
    );
    if (code)
      throw new QAError(
        `${name} exited ${code}: ${Buffer.concat([stdout, stderr]).toString("utf8").trim()}`,
      );
    return stdout.toString("utf8");
  }

  async lifecycle(
    verb: string,
    args: (string | number)[] = [],
    credentials?: NodeJS.ProcessEnv,
  ): Promise<Product> {
    const { data } = JSON.parse(
      await this.checked(
        verb,
        [
          this.hive,
          "--json",
          "--workspace",
          this.workspace,
          "workspace",
          verb,
          ...args,
        ],
        undefined,
        credentials,
      ),
    );
    if (
      data.workspace_root !== this.workspace ||
      data.workspace_id !== this.meta.workspace_id
    ) {
      throw new QAError(
        "Hive reported a different canonical workspace or UUID.",
      );
    }
    return data;
  }

  validatePaths(): void {
    for (const name of mutableEnv) privateDir(this.env[name]);
    privateDir(this.work);
    privateDir(this.workspace);
    for (const path of [
      join(this.workspace, "db/.dolt"),
      join(this.workspace, "assets/.git"),
      join(this.work, ".git"),
      join(this.workspace, "hive-workspace.yml"),
      join(this.env.XDG_CONFIG_HOME, "hive"),
      join(this.workspaceState(), "active-root.json"),
    ])
      canonical(path);
    if (
      !equal(identity(this.workspace), this.meta.workspace_identity) ||
      !equal(identity(this.work), this.meta.work_identity)
    ) {
      throw new QAError("Fixture workspace or Git root has been replaced.");
    }
    for (const name of ["hive", "dolt"] as const) {
      if (digest(regular(this[name])) !== this.meta.binary_sha256?.[name]) {
        throw new QAError(`The pinned ${name} executable changed.`);
      }
    }
  }

  async prepare(
    args: { sourceSha?: string; hiveBin?: string; doltBin?: string },
    work: string,
    extra = "",
  ): Promise<void> {
    if (
      !args.sourceSha ||
      !SHA.test(args.sourceSha) ||
      !args.hiveBin ||
      !args.doltBin
    ) {
      throw new QAError(
        "A new sandbox needs --source-sha, --hive-bin and --dolt-bin from a verified installation.",
      );
    }
    for (const path of [args.hiveBin, args.doltBin])
      fs.accessSync(regular(path), fs.constants.X_OK);
    this.work = join(this.root, "workspaces", slug(work));
    this.save({
      phase: "initializing",
      work,
      source_sha: args.sourceSha,
      fixture: this.fixture,
    });
    privateDir(join(this.root, ".local"), true);
    for (const name of mutableEnv) privateDir(this.env[name], true);
    privateDir(this.bin, true);
    for (const path of [this.work, this.workspace]) {
      privateDir(dirname(path), true);
      fs.mkdirSync(path, { mode: 0o700 });
    }
    const pinned = { hive: "", dolt: "" };
    for (const [name, source] of [
      ["hive", args.hiveBin],
      ["dolt", args.doltBin],
    ] as const) {
      const target = this[name];
      if (info(target)) {
        if (digest(source) !== digest(regular(target)))
          throw new QAError(
            `Existing sandbox tool differs from the verified input: ${target}`,
          );
      } else {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(target, 0o500);
      }
      pinned[name] = digest(target);
    }
    const versions: Record<string, string> = {};
    for (const [name, cmd] of [
      ["hive", [this.hive, "--version"]],
      ["dolt", [this.dolt, "version"]],
      ["git", ["/usr/bin/git", "--version"]],
    ] as const) {
      versions[name] = (await this.checked(`${name}-version`, [...cmd])).trim();
    }
    if (versions.dolt !== "dolt version 2.7.6")
      throw new QAError("This Hive runtime requires Dolt 2.7.6.");
    await this.checked(
      "git-init",
      ["/usr/bin/git", "init", "-q", "--initial-branch=main"],
      this.work,
    );
    await this.checked(
      "git-seed",
      [
        "/usr/bin/git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Synthetic work root",
        "--allow-empty",
      ],
      this.work,
    );
    const { data } = JSON.parse(
      await this.checked("workspace-init", [
        this.hive,
        "--json",
        "workspace",
        "init",
        "--target",
        this.workspace,
        "--register-runtime",
      ]),
    );
    await this.checked(
      "seed",
      [
        this.dolt,
        "sql",
        "-q",
        seed(fs.readFileSync(SEED, "utf8"), this.fixture) + extra,
      ],
      join(this.workspace, "db"),
    );
    this.save({
      phase: "stopped",
      workspace_id: uuid(data.workspace_id),
      workspace_identity: identity(this.workspace),
      work_identity: identity(this.work),
      binary_sha256: pinned,
      tool_versions: versions,
      area_id: this.fixture.area,
      area_revision: this.fixture.revision,
      project_id: this.fixture.project,
      configured: false,
    });
  }

  reader(): NodeJS.ProcessEnv {
    const launch = readJson(join(this.root, ".reader.json"));
    if (
      launch.workspace_id !== this.meta.workspace_id ||
      launch.port !== this.meta.port ||
      launch.workspace_root !== this.workspace ||
      launch.database !== "db"
    ) {
      throw new QAError(
        "Reader details do not match this launch and workspace.",
      );
    }
    const file = regular(launch.reader_password_file);
    if (
      dirname(dirname(file)) !== this.workspaceState() ||
      !basename(dirname(file)).startsWith("run-") ||
      basename(file) !== "reader-password" ||
      fs.lstatSync(file).mode & 0o077
    ) {
      throw new QAError(
        "Reader password file is outside the private launch directory.",
      );
    }
    return {
      HIVE_DOLT_USER: launch.reader_user,
      HIVE_DOLT_PASSWORD: fs.readFileSync(file, "utf8").replace(/\n+$/, ""),
    };
  }

  target() {
    if (!this.meta.port) throw new QAError("The fixture has no runtime port.");
    return [
      "--workspace-id",
      uuid(this.meta.workspace_id),
      "--database",
      "db",
      "--port",
      this.meta.port,
    ];
  }

  workspaceState(): string {
    return canonical(
      join(
        this.env.XDG_STATE_HOME,
        "hive/v2/workspaces",
        uuid(this.meta.workspace_id),
      ),
    );
  }

  async assertStopped(): Promise<Product> {
    const data = await this.lifecycle("status");
    if (
      data.active_root !== "matched" ||
      data.runtime.endpoint !== "unrecorded" ||
      data.pending_request !== "unrecorded"
    ) {
      throw new QAError(
        "Fixture is not a registered, stopped workspace with no pending request.",
      );
    }
    for (const name of [
      "server.json",
      "starting",
      "pending-request.json",
      "stopped-request.json",
    ]) {
      const marker = join(this.workspaceState(), name);
      if (info(marker))
        throw new QAError(
          `Preserving fixture because a runtime or recovery record remains: ${marker}`,
        );
    }
    return data;
  }

  async start(requested?: number) {
    await this.assertStopped();
    const port = loopbackPort(requested);
    this.save({ phase: "starting", port, boot: boot() });
    const launch = await this.lifecycle("start", [
      "--dolt-bin",
      this.dolt,
      "--port",
      port,
    ]);
    writeJson(join(this.root, ".reader.json"), launch);
    this.save({ phase: "running" });
    const credentials = this.reader();
    if (!this.meta.configured) {
      await this.checked(
        "config-setup",
        [
          this.hive,
          "--json",
          "--work-root",
          this.work,
          "--workspace",
          this.workspace,
          "config",
          "setup",
          "--area",
          this.fixture.area,
          "--project",
          this.fixture.project,
          ...this.target(),
        ],
        this.work,
        credentials,
      );
      this.save({ configured: true });
    }
    await this.verifyScope(credentials);
    return this.status();
  }

  async verifyScope(credentials: NodeJS.ProcessEnv): Promise<void> {
    const { data } = JSON.parse(
      await this.checked(
        "config-verify",
        [
          this.hive,
          "--json",
          "--work-root",
          this.work,
          "config",
          "show",
          "--scope",
          "work-root",
          "--verify-runtime",
          ...this.target(),
        ],
        this.work,
        credentials,
      ),
    );
    const expected = {
      workspace_root: this.workspace,
      workspace_id: this.meta.workspace_id,
      work_root: this.work,
      area_id: this.fixture.area,
      project_id: this.fixture.project,
    };
    if (Object.entries(expected).some(([key, value]) => data[key] !== value)) {
      throw new QAError(
        "Configured scope differs from the fixture workspace, work root, Area or Project.",
      );
    }
    if (!canonical(data.work_root_config).startsWith(`${this.root}/`)) {
      throw new QAError("Work-root configuration is outside this sandbox.");
    }
  }

  async status() {
    let data = await this.lifecycle("status");
    if (this.meta.phase === "running") {
      data = await this.lifecycle("status", this.target(), this.reader());
      if (
        data.runtime.process !== "pid_start_verified" ||
        data.committed_identity.workspace_id !== this.meta.workspace_id
      ) {
        throw new QAError(
          "Hive could not verify the selected process and committed workspace UUID.",
        );
      }
    }
    return {
      phase: this.meta.phase,
      work_root: this.work,
      workspace_id: this.meta.workspace_id,
      area_id: this.fixture.area,
      project_id: this.fixture.project,
      port: this.meta.port ?? null,
      hive: data,
    };
  }

  async stop(): Promise<Product> {
    if (this.meta.phase === "stopped") {
      await this.assertStopped();
      return { state: "already-stopped", workspace_id: this.meta.workspace_id };
    }
    if (this.meta.boot !== boot())
      throw new QAError(
        "The launch belongs to another boot; record and data preserved.",
      );
    const data = await this.lifecycle("stop");
    if (data.process_exit !== "pidfd_verified")
      throw new QAError(
        "Hive did not confirm process exit; preserving the fixture.",
      );
    const reader = join(this.root, ".reader.json");
    if (info(reader)) fs.unlinkSync(reader);
    this.save({ phase: "stopped", stop_verified: true });
    return data;
  }

  async clean() {
    await this.assertStopped();
    if (!this.meta.stop_verified)
      throw new QAError(
        "Cleaning requires a recorded Hive pidfd-verified stop.",
      );
    const paths = [
      this.work,
      dirname(this.workspace),
      this.env.HOME,
      this.env.XDG_CONFIG_HOME,
      this.env.XDG_STATE_HOME,
      this.env.XDG_CACHE_HOME,
      this.env.XDG_RUNTIME_DIR,
      this.env.TMPDIR,
    ];
    const owned = paths.map(
      (path) => [privateDir(path), identity(path)] as const,
    );
    this.save({ phase: "cleaning" });
    for (const [path, original] of owned) {
      const parentPath = dirname(path);
      const name = basename(path);
      using parent = directory(parentPath);
      using child = directory(name, parent.fd, original);
      const verify = () => {
        if (
          !equal(identity(parentPath), stamp(fs.fstatSync(parent.fd))) ||
          !ownedTree(parent.fd, name, original)
        ) {
          throw new QAError(
            "The original manual fixture directory was moved or replaced.",
          );
        }
      };
      tree.drain(child.fd, verify);
      verify();
      unlinkAt(parent.fd, name, true);
      if (fs.fstatSync(child.fd).nlink)
        throw new QAError("The manual fixture was renamed before removal.");
    }
    if (this.log) writeJson(join(this.log, "cleaned.json"), this.meta);
    writeJson(this.marker, { ...this.origin, phase: "empty" });
    return { state: "cleaned", retained_evidence: this.evidence ?? null };
  }

  async agentHive(role: string, argv: string[]): Promise<CommandResult> {
    const flags: Record<string, string[]> = {
      "area show": [],
      "project show": [],
      "artifact list": [],
      "artifact show": ["--scope"],
      "artifact create": [
        "--area",
        "--if-match",
        "--kind",
        "--title",
        "--file",
        "--actor",
        "--request-id",
        "--evidence-file",
      ],
    };
    const pair = argv.slice(0, 2);
    const allowed = flags[pair.join(" ")];
    if (!allowed)
      throw new QAError(
        "This QA entry point supports Area/Project show and Artifact list/show/create.",
      );
    const forwarded = [];
    for (let index = 2; index < argv.length; index++) {
      const arg = argv[index];
      if (!arg.startsWith("-")) {
        forwarded.push(arg);
        continue;
      }
      if (!allowed.includes(arg))
        throw new QAError(
          `Option ${arg} is not allowed for this fixture command.`,
        );
      let value = argv[++index];
      if (!value || value.startsWith("-"))
        throw new QAError(`Missing value for ${arg}.`);
      if (arg === "--file" || arg === "--evidence-file") {
        if (!isAbsolute(value)) {
          if (value.split("/").includes(".."))
            throw new QAError(`Invalid path for ${arg}.`);
          value = join(this.work, value);
        }
        if (!regular(value).startsWith(`${this.root}/`)) {
          throw new QAError(
            `${arg} must reference a file inside the selected sandbox.`,
          );
        }
      }
      forwarded.push(arg, value);
    }
    const credentials = this.reader();
    await this.verifyScope(credentials);
    return this.invoke(
      "agent-hive",
      [
        this.hive,
        "--json",
        "--agent",
        "--agent-role",
        role,
        "--work-root",
        this.work,
        "--workspace",
        this.workspace,
        ...pair,
        ...forwarded,
        ...this.target(),
      ],
      this.work,
      credentials,
    );
  }
}
