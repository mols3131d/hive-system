import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test, { type TestContext } from "node:test";
import ts from "typescript";

// The production import policy lives here. Integration tests may inject
// faults into their owning component, so tests are not production inputs.
const components = new Set([
  "cases",
  "config",
  "execution",
  "platform",
  "reporting",
  "results",
  "sandbox",
]);
const managed = "hive-qa.ts";
const manual = "hive-wsl-qa.ts";
const manualHive = "src/sandbox/manual-hive.ts";
const publicFiles = new Set([
  "src/cases/cases.ts",
  "src/config/config.ts",
  "src/execution/run.ts",
  "src/reporting/report.ts",
  "src/results/read-run.ts",
  "src/results/record.ts",
  "src/results/policy.ts",
  "src/results/store.ts",
  "src/sandbox/sandbox.ts",
  manualHive,
]);
const allowed: Record<string, string[]> = {
  [managed]: [
    "cases",
    "config",
    "execution",
    "platform",
    "reporting",
    "results",
    "sandbox",
  ],
  [manual]: ["platform", "sandbox"],
  cases: ["platform"],
  config: ["platform", "results"],
  execution: ["cases", "platform", "results", "sandbox"],
  platform: [],
  reporting: [],
  results: ["platform"],
  sandbox: ["platform"],
};
const caseFileReaders = new Set([
  "digest",
  "encode",
  "equal",
  "hash",
  "identifier",
]);
const reportUtilities = new Set(["node:path", "node:util"]);

interface Dependency {
  name: string;
  line: number;
  typeOnly: boolean;
  values: string[];
}

function* productionFiles(directory: string): Generator<string> {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* productionFiles(path);
    else if (
      entry.isFile() &&
      path.endsWith(".ts") &&
      !path.endsWith(".test.ts")
    )
      yield path;
  }
}

function dependencies(path: string): Dependency[] {
  const file = ts.createSourceFile(
    path,
    fs.readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: Dependency[] = [];
  function record(
    node: ts.Node,
    name: ts.Expression | undefined,
    typeOnly: boolean,
    values: string[],
  ) {
    const line =
      file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    found.push({
      name:
        name && ts.isStringLiteralLike(name) ? name.text : "<computed import>",
      line,
      typeOnly,
      values,
    });
  }
  function visit(node: ts.Node) {
    // Inline type specifiers erase names but leave the module load intact.
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const binding = clause?.namedBindings;
      const names =
        binding && ts.isNamedImports(binding)
          ? binding.elements
              .filter((element) => !element.isTypeOnly)
              .map((element) => element.propertyName?.text ?? element.name.text)
          : binding
            ? ["*"]
            : [];
      record(node, node.moduleSpecifier, Boolean(clause?.isTypeOnly), [
        ...(clause?.name ? ["default"] : []),
        ...names,
      ]);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const names =
        node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements
              .filter((element) => !element.isTypeOnly)
              .map((element) => element.propertyName?.text ?? element.name.text)
          : ["*"];
      record(node, node.moduleSpecifier, node.isTypeOnly, names);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      record(node, node.moduleReference.expression, node.isTypeOnly, ["*"]);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      record(node, node.arguments[0], false, ["*"]);
    } else if (ts.isImportTypeNode(node)) {
      record(
        node,
        ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined,
        true,
        ["*"],
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

const component = (path: string): string =>
  path === managed || path === manual
    ? path
    : path.startsWith("src/") && path.split("/").length >= 3
      ? path.split("/")[1]
      : "";

function inspect(root: string): string[] {
  const files = [
    ...fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => join(root, entry.name)),
    ...productionFiles(join(root, "src")),
  ].map((path) => fs.realpathSync.native(path));
  const show = (path: string) => relative(root, path).split(sep).join("/");
  const known = new Set(files);
  const faults: string[] = [];
  const edges = new Map<string, { target: string; line: number }[]>();
  const options = {
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
  };
  for (const path of files) {
    const from = show(path);
    const group = component(from);
    if (!components.has(group) && group !== managed && group !== manual) {
      faults.push(`${from}:1 -> ${group || "<root>"}: unregistered component`);
      continue;
    }
    const links: { target: string; line: number }[] = [];
    edges.set(from, links);
    for (const { name, line, typeOnly, values } of dependencies(path)) {
      const fail = (reason: string) =>
        faults.push(`${from}:${line} -> ${name}: ${reason}`);
      if (name === "<computed import>") {
        fail("import path is not statically known");
        continue;
      }
      if (!name.startsWith(".")) {
        if (group === "reporting" && (typeOnly || !reportUtilities.has(name)))
          fail("reporting may only import pure presentation utilities");
        if (
          group === "cases" &&
          !typeOnly &&
          !(
            name === "node:crypto" ||
            name === "node:path" ||
            (name === "node:fs" &&
              values.length &&
              values.every((value) => value === "readFileSync"))
          )
        )
          fail("case actions cannot access writable I/O");
        const declaredParser =
          name === "yaml" &&
          [
            "src/config/config.ts",
            "src/platform/yaml.ts",
            "src/results/store.ts",
          ].includes(from);
        if (!name.startsWith("node:") && !declaredParser)
          fail("use a relative component import or a declared QA dependency");
        continue;
      }
      const resolved = ts.resolveModuleName(
        name,
        path,
        options,
        ts.sys,
      ).resolvedModule;
      const target =
        resolved && fs.realpathSync.native(resolved.resolvedFileName);
      if (!target || !known.has(target)) {
        fail("target is outside QA production components or does not resolve");
        continue;
      }
      const to = show(target);
      const toGroup = component(to);
      if (to === manualHive && from !== manual) {
        fail("manual Hive invocation belongs to the manual CLI");
        continue;
      }
      if (group !== toGroup) {
        const typeLink =
          typeOnly &&
          ((from === "src/results/read-run.ts" &&
            to === "src/cases/cases.ts") ||
            (group === "reporting" && to === "src/results/read-run.ts"));
        if (!allowed[group].includes(toGroup) && !typeLink) {
          fail("forbidden component direction");
          continue;
        }
        if (toGroup !== "platform" && !publicFiles.has(to)) {
          fail("target is internal to its component");
          continue;
        }
      }
      if (
        group === "config" &&
        toGroup === "results" &&
        to !== "src/results/policy.ts"
      ) {
        fail("configuration may only use the result policy contract");
        continue;
      }
      if (
        group === "cases" &&
        toGroup === "platform" &&
        !typeOnly &&
        !(
          values.length &&
          ((to === "src/platform/files.ts" &&
            values.every((value) => caseFileReaders.has(value))) ||
            (to === "src/platform/runtime.ts" &&
              values.every((value) => value === "QAError")) ||
            (to === "src/platform/yaml.ts" &&
              values.every((value) => value === "parsePlainQaYaml")))
        )
      ) {
        fail("case actions may only use read and value helpers");
        continue;
      }
      if (
        from === "src/results/read-run.ts" &&
        to === "src/results/store.ts" &&
        !typeOnly
      ) {
        fail("result queries receive only the store read contract");
        continue;
      }
      if (!typeOnly) links.push({ target: to, line });
    }
  }
  const active = new Set<string>();
  const seen = new Set<string>();
  function walk(from: string): void {
    if (seen.has(from)) return;
    active.add(from);
    for (const { target, line } of edges.get(from) ?? []) {
      if (active.has(target))
        faults.push(
          `${from}:${line} -> ${target}: value import cycle (${[...active, target].join(" -> ")})`,
        );
      else walk(target);
    }
    active.delete(from);
    seen.add(from);
  }
  for (const path of edges.keys()) walk(path);
  return faults;
}

test("production QA imports obey the component boundaries", () => {
  const root = fs.realpathSync.native(join(import.meta.dirname, ".."));
  assert.deepEqual(inspect(root), []);
});

function boundaryFixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "hive-qa-boundaries-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const write = (name: string, source: string) => {
    const path = join(root, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, source);
    return path;
  };
  return { root, write };
}

test("only the manual CLI can import the manual Hive adapter", (t) => {
  const { root, write } = boundaryFixture(t);
  write(manualHive, "export const invoke = () => {};");
  write(manual, 'await import("./src/sandbox/manual-hive.ts");');
  assert.deepEqual(inspect(root), []);

  write(managed, 'await import("./src/sandbox/manual-hive.ts");');
  write("src/sandbox/sandbox.ts", 'export { invoke } from "./manual-hive.ts";');
  assert.equal(
    inspect(root).filter((fault) =>
      fault.includes("manual Hive invocation belongs to the manual CLI"),
    ).length,
    2,
  );
});

test("type links pass and unsafe imports fail with source, line, and target", (t) => {
  const { root, write } = boundaryFixture(t);
  write(
    "src/results/read-run.ts",
    'import type { Case } from "../cases/cases.ts"; export type Report = Case;',
  );
  write(
    "src/cases/cases.ts",
    'import { readFileSync, type PathLike } from "node:fs"; export type Case = PathLike; export { readFileSync };',
  );
  write(
    "src/reporting/report.ts",
    'import type { Report } from "../results/read-run.ts"; export type Row = Report;',
  );
  write("src/execution/cleanup.ts", "export const internal = 1;");
  write("src/execution/run.ts", 'export { internal } from "./cleanup.ts";');
  write("hive-qa.ts", 'await import("./src/execution/run.ts");');
  assert.deepEqual(inspect(root), []);

  write(
    "src/reporting/report.ts",
    'export * from "../results/read-run.ts";\nimport fs from "node:fs";',
  );
  write(
    "src/cases/cases.ts",
    'import { writeFileSync } from "node:fs"; export { writeFileSync };',
  );
  write(
    "hive-qa.ts",
    'await import("./src/execution/cleanup.ts");\nawait import(variable);',
  );
  write("src/execution/cleanup.ts", 'export * from "./run.ts";');
  write("src/unknown/new.ts", "export const misplaced = 1;");
  const faults = inspect(root).join("\n");
  assert.match(
    faults,
    /src\/reporting\/report.ts:1 -> .*forbidden component direction/,
  );
  assert.match(
    faults,
    /src\/reporting\/report.ts:2 -> node:fs: .*pure presentation/,
  );
  assert.match(faults, /src\/cases\/cases.ts:1 -> node:fs: .*writable I\/O/);
  assert.match(faults, /hive-qa.ts:1 -> .*internal to its component/);
  assert.match(faults, /hive-qa.ts:2 -> <computed import>: .*statically known/);
  assert.match(
    faults,
    /src\/unknown\/new.ts:1 -> unknown: unregistered component/,
  );
  assert.match(
    faults,
    /src\/execution\/\w+.ts:1 -> src\/execution\/\w+.ts: value import cycle/,
  );
});

test("only declaration-level type links skip module evaluation", async (t) => {
  const { root, write } = boundaryFixture(t);
  write("package.json", '{"type":"module"}');
  write(
    "src/results/read-run.ts",
    'console.log("read-run evaluated"); export type Report = string; export const revision = 1;',
  );
  const target = '"../results/read-run.ts"';
  const samples = [
    {
      name: "import type declaration",
      source: `import type { Report } from ${target}; export type Row = Report;`,
      evaluates: false,
    },
    {
      name: "export type declaration",
      source: `export type { Report } from ${target};`,
      evaluates: false,
    },
    {
      name: "inline type import",
      source: `import { type Report } from ${target}; export type Row = Report;`,
      evaluates: true,
    },
    {
      name: "inline type re-export",
      source: `export { type Report } from ${target};`,
      evaluates: true,
    },
    {
      name: "mixed import",
      source: `import { revision, type Report } from ${target}; export { revision }; export type Row = Report;`,
      evaluates: true,
    },
    {
      name: "mixed re-export",
      source: `export { type Report, revision } from ${target};`,
      evaluates: true,
    },
  ];
  for (const { name, source, evaluates } of samples) {
    await t.test(name, (sample) => {
      const report = write("src/reporting/report.ts", source);
      const child = spawnSync(process.execPath, [report], { encoding: "utf8" });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout, evaluates ? "read-run evaluated\n" : "");
      sample.diagnostic(
        `Node ${process.version}: target ${child.stdout ? "evaluated" : "skipped"}`,
      );
      assert.deepEqual(
        inspect(root),
        evaluates
          ? [
              "src/reporting/report.ts:1 -> ../results/read-run.ts: forbidden component direction",
            ]
          : [],
      );
    });
  }
});

test("inline type import and re-export close value cycles", (t) => {
  const { root, write } = boundaryFixture(t);
  write("src/execution/b.ts", 'import "./a.ts"; export type B = string;');
  write("src/execution/a.ts", 'import type { B } from "./b.ts";');
  assert.deepEqual(inspect(root), []);
  for (const source of [
    'import { type B } from "./b.ts";',
    'export { type B } from "./b.ts";',
  ]) {
    write("src/execution/a.ts", source);
    const faults = inspect(root);
    assert.equal(faults.length, 1, source);
    assert.match(faults[0], /value import cycle/);
  }
});
