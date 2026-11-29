---
description: "Select portable Hive agent assets for an explicitly authorized data workspace, separate from the system development harness."
---

# Distributable Hive Agent Assets

This directory is the Rulesync input root for the Hive workflow Skill. The Skill lives in `skills/hive-workflow/SKILL.md`.

The root `.rulesync/` and `rulesync.jsonc` configure the system development harness. Use the product Skill from this directory and follow the [Dolt workspace contract](../docs/architecture/dolt-workspace-contract.md).

| Source | Purpose |
| --- | --- |
| [hive-workflow](skills/hive-workflow/SKILL.md) | Scoped read-only resumption and explicitly authorized Dolt workflows |

## Install the Skill

Pair the Skill with a reviewed [CLI installation](../docs/guides/getting-started.md#install-the-cli) from the same system revision. Keep a locally readable checkout at the workspace descriptor's policy pin for `context resolve`. In an explicitly authorized consumer directory, outside the external project and outside the data record tree if host discovery would inject management files, select only `skills`. For example, with Rulesync 43.12.0 and a consumer-local config:

```jsonc
{
  "inputRoots": ["/absolute/path/to/reviewed/hive-system/agents-configs"],
  "targets": ["codexcli"],
  "features": ["skills"],
  "outputRoots": ["."],
  "delete": false
}
```

Save this as `rulesync.jsonc` in the chosen consumer directory or apply the selection to its reviewed configuration. Choose only the intended target. Rulesync also provides `antigravity-ide` and `antigravity-cli` Skill projections. Run `rulesync generate --config rulesync.jsonc --dry-run` there, review the proposed paths and any replacement of existing Skills, then explicitly run `rulesync generate --config rulesync.jsonc` for the approved output. Keep projections local and untracked. Check discovery and management-file exclusion in the intended host before using the Skill for execution. Projection alone establishes generated content. [Harness verification](../docs/development/agents/harness.md)

### Verify discovery in Codex CLI

Use the `codexcli` target and start Codex CLI from the consumer directory. Its working directory and automatically loaded instructions should exclude the Hive data tree, system source tree, and external projects. Use a consumer profile with only the approved host tools and account access. Under WSL2, run the Linux Codex and Hive executables in the same Ubuntu instance, and verify that the host's permission settings allow the selected Hive invocation to reach the owned loopback endpoint.

Find `hive-workflow` in the Skill picker and check that it selects the consumer's `.agents/skills/hive-workflow/SKILL.md`. Invoke `$hive-workflow` with a scoped inspection request. To reopen a saved session from the same consumer, run `codex resume SESSION_ID` and recheck the latest Hive scope, revision and Claim before continuing.

Record the Codex version, selected Skill source path and first observed scoped Hive invocation. Check that Codex loaded only the intended context and that an equivalent consumer without the Skill does not list it.

### Reuse one reader binding

In the operator's Bash shell, use the optional [reader helper](skills/hive-workflow/scripts/reader.bash) to save typing the same explicit workspace and launch endpoint. Source the reviewed copy from the consumer projection after starting and verifying the selected runtime with the [WSL2 runbook](../docs/guides/wsl2.md#start-inspect-and-stop). With the runbook's variables and the separately selected policy, Soul commit, actor and scope:

```bash
source .agents/skills/hive-workflow/scripts/reader.bash
hive_bind_reader "$hive" "$ws" "$id" "$db" "$port" "$reader_user" "$reader_file"
hive_read workspace status
hive_read context resolve --policy-root "$policy_root" --asset-commit "$asset_commit" \
  --role drone --actor "$actor" --area "$area" --issue "$issue"
hive_read issue ready --area "$area"
```

The helper keeps the binding in the current shell and supplies the password only to the selected Hive process. Keep the launch response, password file and binding in the operator's shell. Rebind with fresh credentials after each restart or target change. Each inspection still takes its own explicit scope and any required invocation evidence. Use the regular CLI for writes with explicit writer target, current decision, revision, request ID and Claim checks.

The Skill defaults to read-only inspection and context resumption. The host and operator control tool permissions, process isolation and external accounts. To enforce the Queen-only external publication boundary, give workers only the external read permissions they need and verify that the host isolates them from write credentials. Use the [manual workflow](../docs/guides/getting-started.md#inspect-or-resume-work) if the host cannot load the Skill or isolate the required context.
