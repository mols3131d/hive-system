import fs from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isMap, isScalar } from "yaml";
import { canonical, hash, uid } from "../platform/files.ts";
import { errorCode, openAt, QAError } from "../platform/linux.ts";
import { parseQaYaml } from "../platform/yaml.ts";
import {
  DELETE_BUDGET,
  MIB,
  type Policy,
  type Tools,
} from "../results/policy.ts";

const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const DAY = 86400;
const DEFAULTS = {
  capacity_mib: 1024,
  private_raw_retention_days: 7,
  shareable_copy_retention_days: 30,
};
const LIMITS = {
  capacity_mib: 1048576,
  private_raw_retention_days: 3650,
  shareable_copy_retention_days: 3650,
};
const policyKeys = Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[];
const toolKeys = [
  "hive",
  "hive_sha256",
  "hive_source_sha",
  "dolt",
  "dolt_sha256",
];

export function config(
  path: string,
  explicit: boolean,
): [Policy, Partial<Tools>, { suite?: string }] {
  canonical(path);
  let raw = Buffer.alloc(0);
  const limit = 64 * 1024;
  try {
    const fd = openAt(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const entry = fs.fstatSync(fd);
      if (!entry.isFile() || entry.uid !== uid || entry.mode & 0o022) {
        throw new QAError(
          "QA config must be a user-owned regular file without group/other write access.",
        );
      }
      if (entry.size > limit)
        throw new QAError("QA configuration is larger than 64 KiB.");
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(
          fd,
          bytes,
          length,
          bytes.length - length,
          null,
        );
        if (!count) break;
        length += count;
      }
      if (length > limit)
        throw new QAError("QA configuration is larger than 64 KiB.");
      raw = bytes.subarray(0, length);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    if (explicit) throw new QAError(`QA configuration does not exist: ${path}`);
  }
  const document = parseQaYaml(raw, { intAsBigInt: true });
  function mapping(
    node: unknown,
    name: string,
    allowed: readonly string[],
  ): Map<string, unknown> {
    const entries = new Map<string, unknown>();
    if (node === undefined) return entries;
    if (!isMap(node) || node.tag) {
      throw new QAError(`QA YAML ${name} must be a mapping.`);
    }
    for (const { key, value } of node.items) {
      if (!isScalar(key) || key.tag || typeof key.value !== "string") {
        throw new QAError(`QA YAML ${name} keys must be strings.`);
      }
      if (!allowed.includes(key.value)) {
        throw new QAError(`Unknown QA configuration key: ${name}.${key.value}`);
      }
      entries.set(key.value, value);
    }
    return entries;
  }
  const sections = mapping(document.contents ?? undefined, "root", [
    "results",
    "tools",
    "qa",
  ]);
  const results = mapping(sections.get("results"), "results", policyKeys);
  function strings(name: string, allowed: readonly string[]) {
    const entries = mapping(sections.get(name), name, allowed);
    return Object.fromEntries(
      [...entries].map(([key, node]) => {
        if (!isScalar(node) || node.tag || typeof node.value !== "string") {
          throw new QAError(`QA YAML ${name}.${key} must be a string.`);
        }
        return [key, node.value];
      }),
    );
  }
  const tools = strings("tools", toolKeys);
  const defaults = strings("qa", ["suite"]);
  const values = { ...DEFAULTS };
  for (const [name, node] of results) {
    const key = name as keyof typeof DEFAULTS;
    const value = isScalar(node) && !node.tag ? node.value : undefined;
    if (
      typeof value !== "bigint" ||
      value < 1n ||
      value > BigInt(LIMITS[key])
    ) {
      const unit = key === "capacity_mib" ? "MiB" : "days";
      throw new QAError(
        `Invalid result policy value: results.${key} must be an integer from 1 to ${LIMITS[key]} (${unit}).`,
      );
    }
    values[key] = Number(value);
  }
  return [
    {
      schema: 1,
      config_path: path,
      config_sha256: hash(raw),
      capacity_bytes: values.capacity_mib * MIB,
      deletion_budget: DELETE_BUDGET,
      private_raw_seconds: values.private_raw_retention_days * DAY,
      shareable_copy_seconds: values.shareable_copy_retention_days * DAY,
    },
    tools as Partial<Tools>,
    defaults,
  ];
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
