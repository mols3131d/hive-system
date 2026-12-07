---
description: "Read before changing Hive code, tests, development tools, agent assets or documentation."
---

# Development

Keep executable contracts in code, tests and configuration, and authoring conventions in templates. This document provides the shared context needed to develop Hive.

## Getting started

Use existing tools where possible; provision only missing prerequisites for the task, with authorization. Git, Rustup and mise are installed separately.

- Rust: [rust-toolchain.toml](../rust-toolchain.toml) selects the toolchain; [Rust CI](../.github/workflows/rust.yml) owns build and test commands. See the [WSL2 runbook](guides/wsl2.md) for platform prerequisites and an isolated installation.
- Shared tools: run `mise install` when needed; [mise.toml](../mise.toml) owns tool requests and tasks. For npm-backed scripts and tests, install dependencies with `mise exec -- npm ci --ignore-scripts`. See [package.json](../package.json) and [repository checks](../.github/workflows/repo-checks.yml).
- Agent setup: use `mise run setup` for initial setup, or `mise run agents-restore` to restore an accepted lock. Setup can change generated files and clone-local Git settings; it is not required for every development task.

## Development practices

- Keep component responsibilities, dependencies and data flow visible. Preserve independent change and verification boundaries; address root causes with the smallest sufficient change. Avoid speculative abstractions.
- Keep source and test paths predictably related without duplicating tests solely to mirror a tree.
- Prefer native commands or short tasks to custom scripts. Define automation interfaces and side effects; keep validation read-only and preserve existing consumers. See [scripts/](../scripts/README.md).
- Verify affected behavior using the relevant checks. For installed CLI verification, use reviewed Hive/Dolt binaries and disposable synthetic workspaces. See [CLI verification](guides/cli-verification.md), [WSL2](guides/wsl2.md) and the [Hive QA tool](../tools/hive-qa/README.md).
- Before editing Hive QA, read its [scoped instructions](../tools/hive-qa/AGENTS.md) and follow [Start a change](../tools/hive-qa/README.md#start-a-change) to find the contracts and checks for the affected paths.

### Git and collaboration

- Use dedicated topic branches for changes to the default branch. Preserve unrelated work; inspect staged changes before committing.
- Use [.gitmessage](../.gitmessage) for commits and the applicable [GitHub template](../.github/templates/README.md) when authoring issues, PRs or reviews.
- Prefer follow-up commits for shared work; checkpoint at meaningful handoffs and recheck state on resumption. Resolve conflicts against intended behavior and verify the combined diff. Shared history rewrites and destructive recovery require explicit authorization; use a lease for authorized force-pushes. Retire branches only after preserving their useful work.

## Tooling

### Tool versions

Major-prefix requests can drift. Review release changes and generated or lint diffs on Rulesync, rumdl and Biome upgrades; check compatibility for Node.js and Lefthook. Use a reviewed `mise.lock` when exact tool reproducibility matters.

### Agent Assets

- Development assets belong to `.rulesync/` and [rulesync.jsonc](../rulesync.jsonc); distributable Hive assets belong to [agents-configs/](../agents-configs/README.md). Do not mix scopes or edit generated projections. Upstream sources remain upstream-owned unless ownership is explicitly transferred.
- Review provenance, trust and runtime compatibility when changing selections. Do not implicitly refresh on a frozen lock mismatch. Preview destructive projection changes where possible; inspect resulting lock, projection and ignore diffs before committing.
- When retiring development projections, preview the exact scope with `mise run agents-retire -- <targets> --features <features>`. Supply explicit comma-separated lists of retired targets and features. Review the preview and add `--apply` only for approved removal. Applying also refreshes managed ignore entries using the active selection. Setup and restore cannot infer previously configured targets.
- Scope instructions to actual responsibilities; use supported path-matched rules and task-selected Skills where appropriate.
- When evaluating the harness or changing instruction loading, distinguish configured, reachable and observed applied. Verify actual instruction/Skill loading and representative behavior, including permission boundaries; record runtime, ref, loaded sources, outcome and limitations. Untested runtimes remain unverified.

## Documentation

- Keep a single canonical owner: [GOAL.md](GOAL.md) for product outcomes and scope, [architecture/](architecture/README.md) for technical decisions and workspace contracts, and [guides/](guides/README.md) for detailed procedures.
- Add or split documents for distinct reader needs. Link directly to known owners; use [INDEX.tsv](INDEX.tsv) for unknown topics. Avoid redundant entrypoints, generic explanations and duplication of code, configuration or templates.
- Preserve meaningful facts, constraints, exceptions and evidence; distinguish implemented behavior, proposals and verification. Minimize total reading, reasoning, navigation and maintenance cost.

### Frontmatter and indexing

Use a concise YAML `description` on ordinary documents under `docs/`, describing when to select the document or directory. Add optional metadata only for an actual consumer. Other surfaces follow their own contracts.

Derive indexes from canonical metadata; do not edit generated indexes directly. Review affected links, metadata and index drift. The [generator](../scripts/generate-docs-index.ts), [npm scripts](../package.json) and [documentation CI](../.github/workflows/docs-index.yml) own generation and validation.
