# Development

Read before changing Hive's code, tests, development tools, agent assets or documentation. Keep product requirements in [Goals](docs/goal/README.md), technical contracts in [Architecture](docs/architecture/README.md), and detailed procedures in [Guides](docs/guides/README.md). This document owns shared development guidance; configuration, code and tests own executable contracts.

## Development practices

- Confirm repository, branch, working state and task scope. Respect existing changes, applicable standards and runtime contracts; avoid speculative abstractions and unnecessary tooling.
- Preserve clear component responsibilities, visible dependencies and data flow, and independent verification boundaries. Use the smallest sufficient change addressing the cause. Keep tests and source paths predictably related; do not duplicate tests solely to mirror a tree.
- Keep the public system separate from user data. Use isolated synthetic workspace records and disposable environments for verification. Never commit credentials, live workspace records or private session data.
- Prefer existing native commands or short [mise tasks](mise.toml) to new scripts. For project-owned automation, define arguments, exit codes and side effects, preserve callers and generated formats, and keep check commands read-only. Find existing automation in [scripts/README.md](scripts/README.md).
- Use established build, lint and test commands. Review the actual diff and affected contracts, and distinguish completed checks from unavailable, skipped or unverified work.

### Rust CLI

Install Rust via Rustup; [rust-toolchain.toml](rust-toolchain.toml) selects the compiler, rustfmt and Clippy. Use the checks in [Rust CI](.github/workflows/rust.yml).

```sh
cargo test --locked --all-targets
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked
```

For an isolated installation:

```sh
hive_install_root=$(mktemp -d)
cargo install --locked --path . --root "$hive_install_root"
"$hive_install_root/bin/hive" --help
"$hive_install_root/bin/hive" --version
```

For product-specific checks, use [CLI verification](docs/guides/cli-verification.md) and the [WSL2 runbook](docs/guides/wsl2.md). Use an isolated synthetic workspace; verify the installed binary and pinned Dolt when required.

### Git and collaboration

- Inspect the branch, `git status --short`, diff and intended base before edits or integration. Use a dedicated topic branch for proposed default-branch changes. Keep one reviewable purpose per commit; include related tests and documentation. Stage only intended changes and inspect `git diff --cached` and `git diff --cached --check`.
- Follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `type[(scope)][!]: description`. [.gitmessage](.gitmessage) owns the selected types and style. Keep simple commits to a subject; use bodies/footers for material reasons, decisions, breaking changes or verification limits. The template guides editor-based commits, not `git commit -m`, and is not a validator.
- Use [session recovery checkpoint commits](https://github.com/mols3131d/mols-agent-assets/blob/main/catalog/patterns/workflow/session-recovery-checkpoint-commits.md) at meaningful handoffs. Record costly-to-reconstruct decisions, actual checks and remaining conditions without implying merge readiness. Recheck the ref and working state on resumption.
- Confirm remote, target and authority before publishing, integrating or retiring branches. Prefer follow-up commits after sharing. Resolve conflicts against intended behavior and recheck the combined diff. Do not rewrite shared history without explicit coordination; use a lease if an authorized force-push is necessary.
- Identify the owner and state of work before recovery. Inspect staged/unstaged changes, conflicts and reflog as applicable. Unstage without discarding working files. Destructive restore, reset, clean and history rewrites require exact scope and authorization. Passing checks do not grant merge or release permission.
- Use the relevant [GitHub authoring template](.github/templates/README.md) for issues, PRs and reviews; record actual evidence and material limitations.

## Tooling

### Setup

[mise.toml](mise.toml) owns shared tools and tasks; Git, mise and Rustup are installed separately. Inspect configuration, sources, trust and proposed local/repository changes before authorizing setup.

```sh
mise install
mise run setup
git status --short
mise run agents-preview
mise run check
```

Run from the Git repository root. Setup installs/projects development Agent Assets and configures the clone-local commit template. Review `rulesync.lock`, generated projections, `.gitignore` and `.git/info/exclude`; commit only intended changes. For Git alone, use `git config --local commit.template .gitmessage`.

### Tasks and checks

| Task | Effect |
| --- | --- |
| `mise run setup` | Resolve assets, generate projections and configure local commit template |
| `mise run agents-restore` | Restore reviewed lock with frozen resolution; fail on mismatch |
| `mise run agents-refresh` | Intentionally update upstream assets and regenerate |
| `mise run agents-check` | Read-only asset configuration validation, not runtime activation |
| `mise run agents-preview` | Inspect write/delete plan from installed sources, without changing projections |
| `mise run agents-retire -- <targets> --features <features> [--apply]` | Preview retired outputs; apply only explicitly authorized cleanup |
| `mise run check` | Read-only shared formatting, lint and hook configuration checks; not application tests |
| `mise run format` | Write repository-wide Markdown and Biome formatting |

Use native scoped commands for small changes. [.rumdl.toml](.rumdl.toml) owns Markdown formatting/lint; [biome.json](biome.json) owns supported code/config checks (not Markdown). [lefthook.yml](lefthook.yml) defines opt-in staged-file checks without rewriting or re-staging. Inspect existing hooks and `core.hooksPath` before authorized installation; API commits and CI do not run local hooks.

### Tool versions

mise requests major prefixes, not exact builds. Validate upgrades and inspect resulting diffs; use a reviewed `mise.lock` when exact reproducibility is needed.

- Strict review: Rulesync, rumdl (minor upgrades of major zero may break), Biome (keep the schema URL compatible).
- Loose review: Node.js and Lefthook (verify runtime/CLI and staged-check compatibility).
- Review mise's own stable releases separately. Node.js supports development tooling, not the Rust product runtime. Agent Asset revisions are locked separately.

### Agent Assets

| Scope | Source | Consumer |
| --- | --- | --- |
| Development | `.rulesync/` and [rulesync.jsonc](rulesync.jsonc) | Agents changing Hive |
| Distribution | [agents-configs/](agents-configs/README.md) | Agents using Hive in user workspaces |

- Do not mix scopes. Prefer verified reusable assets over duplicates; check source provenance, scope, trust and runtime compatibility. Maintain the canonical declaration/source, never hand-edit generated vendor projections. Upstream assets remain upstream-owned unless ownership is deliberately transferred.
- Review lock, projection and managed-ignore changes after authorized setup, refresh or retirement. Restore from the accepted lock; do not substitute an implicit refresh for a frozen mismatch. Preview and authorize retirement explicitly because routine generation cannot infer old targets/features. Preview of installed sources is not proof of a future refresh's changes. If upstream resolution hits an API limit, use an authorized token in the environment, never in tracked files.
- Root [AGENTS.md](AGENTS.md) routes shared instructions; use scoped instructions for unique subtree requirements, native path-matched rules when supported, and task-selected Skills for reusable capabilities. Do not add rules or Skills merely to fill categories.
- Distinguish **configured**, **reachable**, and **observed applied**. On an available runtime, trace the loaded root/scoped instructions and actual Skill source, exercise a representative task on a separate branch, and check behavior and permission boundaries. Record runtime/ref, loaded sources, observed outcome and verification limits; untested runtimes are unverified.

## Documentation

### Ownership and writing

- Keep one canonical owner for each requirement, procedure or policy. Common development guidance belongs here; product behavior and technical contracts belong with their product owners. Refer directly to known files/sections; use [docs/INDEX.tsv](docs/INDEX.tsv) only when the topic owner is unknown.
- Add or split a document only for a distinct recurring reader need. Avoid redundant directory entrypoints, repeated explanations, placeholders and speculative structure. A README describes scope, first action and meaningful choices; do not duplicate its detailed owners.
- Preserve facts, decisions, identifiers, sources, conditions, exceptions and evidence. Distinguish implemented behavior, proposals and verified results. Do not duplicate executable values or generic tool/Skill knowledge.
- Prefer concise prose for linear explanations, tables for meaningful comparisons, and Mermaid only when relationships or transitions benefit from a diagram. Keep essential meaning readable without rendering. Quantify progress only with countable verified outcomes.
- Review changed links, formatting, metadata and generated indexes. Minimize total reading, navigation, reasoning and maintenance cost rather than document length alone.

### Frontmatter and indexing

Ordinary `docs/**/*.md` documents, including directory READMEs, use YAML frontmatter with a concise nonempty `description` explaining **when to select** the document. A directory README describes its scope. Add optional metadata only for a real consumer. Root README, DEVELOPMENT and runtime/template-owned files follow their own contracts; standalone validated entrypoints are listed in [package.json](package.json).

```yaml
---
description: "Read when verifying the installed Hive CLI."
---
```

[scripts/generate-docs-index.ts](scripts/generate-docs-index.ts) generates deterministic TSV from canonical descriptions. The default index is shallow; `--root` and `--depth all` support other scopes. `--check` validates nested metadata without writing; `--validate FILE...` checks standalone documents. Do not edit generated indexes directly.

```sh
npm ci --ignore-scripts
npm run docs:index
npm run docs:index:check
npm run docs:frontmatter:check
npm run test:docs
npm run typecheck:scripts
```

[Documentation CI](.github/workflows/docs-index.yml) validates metadata and index drift. For same-repository PRs with repairable drift, it generates/verifies the index and a separate job commits only `docs/INDEX.tsv` without executing PR code; a non-force push rejects stale heads. Other events validate without automatic commits. [Repository checks](.github/workflows/repo-checks.yml) own shared checks and script type checking.
