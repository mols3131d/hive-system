import { isScalar, LineCounter, parseDocument, visit } from "yaml";
import { QAError } from "./runtime.ts";

export function parseQaYaml(
  raw: Buffer,
  { intAsBigInt = false }: { intAsBigInt?: boolean } = {},
) {
  const lineCounter = new LineCounter();
  const document = parseDocument(
    new TextDecoder("utf-8", { fatal: true }).decode(raw),
    {
      intAsBigInt,
      lineCounter,
      merge: false,
      prettyErrors: false,
      schema: "core",
      strict: true,
      uniqueKeys: true,
    },
  );
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const { line, col } = lineCounter.linePos(problem.pos[0]);
    throw new QAError(
      `Invalid QA YAML at line ${line}, column ${col}: ${problem.message}`,
    );
  }
  return document;
}

export function parsePlainQaYaml(raw: Buffer): unknown {
  const document = parseQaYaml(raw);
  visit(document, {
    Alias() {
      throw new QAError("Aliases are not allowed in QA YAML.");
    },
    Node(_key, node) {
      if (node.tag) throw new QAError("Tags are not allowed in QA YAML.");
    },
    Pair(_key, pair) {
      if (
        !isScalar(pair.key) ||
        typeof pair.key.value !== "string" ||
        pair.key.value === "<<"
      )
        throw new QAError("QA YAML requires string keys and disallows merges.");
    },
  });
  return document.toJS({ maxAliasCount: 0 });
}
