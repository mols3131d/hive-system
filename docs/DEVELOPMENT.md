---
description: "Read before changing Hive code, tests, development tools, agent assets or documentation."
---

# Development

Configuration, code, tests and templates own what they express. This document owns repository-wide guidance that those sources cannot express; do not duplicate their commands, values or conventions.

## Development practices

- Keep component responsibilities, dependencies and data flow visible. Preserve independent change and verification boundaries; address root causes with the smallest sufficient change.
- Keep source and test paths predictably related, without duplicating tests solely to mirror a tree.
- Prefer native commands or short tasks to custom scripts. Define automation interfaces and side effects; keep validation read-only and preserve existing consumers.

### Rust CLI

Use [Rust CI](../.github/workflows/rust.yml) for build and test commands. For installed CLI verification, use an isolated installation, disposable synthetic workspaces and the reviewed Hive/Dolt binaries. See [CLI verification](guides/cli-verification.md) and the [WSL2 runbook](guides/wsl2.md).

### Git and collaboration

- Use dedicated topic branches for changes to the default branch. Preserve unrelated work; inspect staged changes before committing.
- Use [.gitmessage](../.gitmessage) and the applicable [GitHub template](../.github/templates/README.md).
- Prefer follow-up commits for shared work. Resolve conflicts against intended behavior and verify the combined diff. Shared history rewrites and destructive recovery require explicit authorization; use a lease for authorized force-pushes.

## Tooling

### Setup

Install Git, mise and Rustup separately. From the repository root, review and authorize `mise install` and `mise run setup`. Discover shared tasks in [mise.toml](../mise.toml), npm scripts in [package.json](../package.json), and CI checks in [.github/workflows/](../.github/workflows/).

### Tool versions

Review upgrades for compatibility; review release changes and generated diffs particularly for Rulesync, rumdl and Biome. Use a reviewed `mise.lock` when exact tool reproducibility is required.

### Agent Assets

- Development assets belong to `.rulesync/` and [rulesync.jsonc](../rulesync.jsonc); distributable Hive assets belong to [agents-configs/](../agents-configs/README.md). Do not mix scopes or edit generated projections.
- Review upstream provenance, trust and runtime compatibility before changing selections. Restore reviewed locked revisions; do not implicitly refresh on a frozen mismatch. Inspect lock, projection and ignore changes, including proposed deletions, before applying or committing them.
- Scope instructions to actual responsibilities; use supported path-matched rules and task-selected Skills where appropriate.
- Distinguish configured, reachable and observed applied. Verify actual instruction/Skill loading and representative behavior; record the runtime, ref, loaded sources, outcome and limitations. Untested runtimes remain unverified.

## Documentation

- Keep a single canonical owner; put product requirements in [Goals](GOAL.md), technical contracts in [Architecture](architecture/README.md), and detailed procedures in [Guides](guides/README.md).
- Add or split documents only for distinct reader needs. Link directly to known owners and use [INDEX.tsv](INDEX.tsv) for unknown topics. Avoid redundant entrypoints, generic explanations and duplication of code, configuration or templates.
- Preserve meaningful facts, constraints, exceptions and evidence; distinguish implemented behavior, proposals and verification. Minimize total reading, reasoning, navigation and maintenance cost.

### Frontmatter and indexing

Use a concise YAML `description` on ordinary documents under `docs/`, describing when to select the document or directory. Add optional metadata only for an actual consumer. Other surfaces follow their own contracts.

Derive indexes from canonical metadata; never edit generated indexes directly. Review links, metadata and index drift after documentation changes. The [generator](../scripts/generate-docs-index.ts), [npm scripts](../package.json) and [documentation CI](../.github/workflows/docs-index.yml) own generation and validation.
