---
description: "Follow when creating a project from this template and adapting example scripts, tools and CI to its technology stack."
---

# Set Up a Project from This Template

To create a Project record in Hive, follow [First ready Issue](getting-started.md#first-ready-issue).

The template provisions **shared agent and documentation tooling**, not an application framework. Keep the included Node.js documentation indexer independently of the application's language when it remains useful.

## First project

1. Create a repository using **Use this template**. Replace the root [README](../../README.md) with the new project's purpose and first-use instructions. Review the inherited [license](../../LICENSE) and keep legally required notices.
2. Choose the application runtime and adapt the [development tasks](../../mise.toml) and CI before setup. Keep the shared Node.js tools wherever the project still uses them.
3. Review [Initial Tool Setup](../DEVELOPMENT.md#getting-started), the sources in [Rulesync](../../rulesync.jsonc) and [mise](../../mise.toml), and approve their external downloads and project/local writes before running `mise run setup` and the [initial agent asset setup](../DEVELOPMENT.md#agent-assets). Run `mise run check` to verify the checkout.
4. Inspect the generated `rulesync.lock`, runtime projections and managed ignore entries (`.gitignore` and `.git/info/exclude` for `.agents/skills/`); commit only reviewed intended artifacts. Use `rulesync generate --dry-run --json` to preview generation. For later reinstallations use `rulesync install --frozen` with the accepted lock.
5. Record actual outcomes in [Goals](../GOAL.md), technical decisions in [Architecture](../architecture/README.md), and shared contributor guidance in [Development](../DEVELOPMENT.md); keep executable commands in their configurations. Remove guidance that describes only the starter.
6. Verify at least one actual agent's instruction/Skill loading path using [Harness Verification](../DEVELOPMENT.md#agent-assets). Inspect the new repository's GitHub protection and required checks as described below.

## Keep or remove the documentation example

The [index generator](../../scripts/generate-docs-index.ts), [tests](../../tests/scripts/generate-docs-index.test.ts) and [documentation CI workflow](../../.github/workflows/docs-index.yml) use dependencies from the shared [npm manifest](../../package.json) and [lockfile](../../package-lock.json). [Repository checks](../../.github/workflows/repo-checks.yml) also use that setup for [Hive QA](../../tools/hive-qa/README.md).

- **Keep (default when useful):** retain the script, tests and CI independently. Rename the package to the derived project when appropriate and synchronize its npm lockfile. Add application test/build jobs separately; a passing documentation workflow is not an application test.
- **Retire (only when unnecessary):** remove the generator, its tests, indexer-only npm commands and dependencies, the documentation CI workflow and the generated `docs/INDEX.tsv` together. Keep `npm ci --ignore-scripts`, `typecheck:scripts` and their shared configuration while Hive QA or other retained tools depend on them. Update [document navigation](../DEVELOPMENT.md#documentation), [agent routing](../../AGENTS.md) and any other references to the retired index.

If keeping the index, use its [indexing contract](../DEVELOPMENT.md#frontmatter-and-indexing) for deterministic output, metadata validation and read-only drift checks. Do not edit generated `docs/INDEX.tsv` directly. Keep shared [mise](../../mise.toml) and [Rulesync](../../rulesync.jsonc) configuration only as needed; update the lock when changing selected sources.

## Check the new GitHub repository

GitHub template files and GitHub-hosted settings are different surfaces. **Do not assume this template's Ruleset, branch protection, required checks, code-owner review, repository permissions or merge settings were copied.**

1. In the **new repository** (not this template), inspect `Settings → Rules → Rulesets` and any branch-protection settings for `main`: allowed merges, required reviews, and required checks. Compare required check names with the jobs the new repository actually runs, and do not mark path-filtered workflows (such as `docs-index.yml` with `paths:`) as unconditional required checks unless their triggers match every PR.
2. Inspect `Settings → Actions` and workflow files for permissions and available runner/check coverage. Check any `CODEOWNERS` requirement against files and maintainers that actually exist in the new project.
3. Record missing protections/checks as gaps, not inherited defaults. Change GitHub-hosted settings only after confirming the destination account, repository and administrative authority; no setup command in this template changes them.

Before considering the new project ready, verify its shared formatter/index checks, application-specific checks when defined, a representative agent task, and the effect of running setup twice. Inspect `git status --short` and document unavailable runtime or GitHub checks as **unverified**, not passed. Local Git hooks follow [lefthook.yml](../../lefthook.yml).
