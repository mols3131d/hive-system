---
description: "Use when running or maintaining the installed Hive CLI's named WSL2 fixtures and local QA suites."
---

# Hive QA

Use [`hive-wsl-qa.ts`](hive-wsl-qa.ts) for a named WSL2 fixture and
[`hive-qa.ts`](hive-qa.ts) for catalog-driven regression, reports, and
reconciliation. The [WSL2 guide](../../docs/guides/wsl2.md#run-independent-local-cli-qa)
covers verified tools, private fixture directories, and the installed CLI tests.

Both entry points use the repository's root npm dependencies and Node.js
26.1.0 or later with `--experimental-ffi`. Run the help commands from the
repository root:

```sh
npm ci --ignore-scripts
node --experimental-ffi tools/hive-qa/hive-qa.ts --help
node --experimental-ffi tools/hive-qa/hive-wsl-qa.ts --help
npm run test:hive-qa
```

The implementation and [case catalog](src/catalog.toml) live in
[`src/`](src/), with QA-specific inputs in [`fixtures/`](fixtures/) and
verification in [`tests/`](tests/). The
[workspace scope SQL](../../tests/fixtures/workspace-scope.sql) also serves
the Rust integration tests.
