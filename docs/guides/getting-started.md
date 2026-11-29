---
description: "Follow to create, resume, review or deliver a Hive work bundle and retain only useful artifacts."
---

# Get started with Hive

Choose the Hive data workspace and its reviewed policy revision independently of the project you are editing. Keep the CLI, data and optional agent assets in explicitly authorized local destinations outside external projects.

## Install the CLI

On Ubuntu WSL2, follow the [installation and runtime runbook](wsl2.md) for tool preparation, verified installation, workspace reuse, and an independent restore.

Use a reviewed Hive system revision and its locked Rust dependencies. For the owned v2 runtime and guarded writes, use Linux on a supported local filesystem with procfs and verified Dolt 2.7.6. Check the [runtime requirements and workspace layout](../architecture/dolt-workspace-contract.md) before using a workspace. From the reviewed checkout, select an explicit, user-owned installation root outside the system and external project trees:

```sh
cargo install --locked --path . --root /absolute/path/to/hive-install
/absolute/path/to/hive-install/bin/hive --version
/absolute/path/to/hive-install/bin/hive workspace doctor --help
```

Record the reviewed source revision with the binary version. Use the installed executable by absolute path or through a user-selected `PATH`. Installation and workspace initialization, registration and runtime start are separate actions. Use the [bootstrap procedure](../development/README.md#dolt-workspace-initialization) only for an explicitly authorized new workspace. The [v2 Skill](../../agents-configs/README.md#install-the-skill) is optional and uses the same CLI.

For Codex sessions, follow the [consumer setup and native discovery steps](codex-cli.md), including the optional Bash reader helper for repeated scoped reads.

## Select a work root

From the intended project or linked worktree on Linux, use the verified running workspace's explicit endpoint to set up your first work scope. Starting the workspace and selecting a work scope are separate steps. [WSL2 runtime procedure](wsl2.md#start-inspect-and-stop)

```sh
hive config setup --work-root "$work_root" --workspace "$workspace" \
  --area "$area_id" --project "$project_id" \
  --workspace-id "$workspace_id" --database "$database" --port "$port"
hive --json config show --scope work-root --work-root "$work_root"
hive --json config show --scope work-root --work-root "$work_root" --verify-runtime
hive --json artifact list --work-root "$work_root"
hive --json issue ready --work-root "$work_root"
```

Setup prompts for missing workspace, Area and Project selections on an interactive text terminal. Use `area list` and `project list` with the current authenticated endpoint to find their exact IDs. Supply all selections explicitly for unattended runs. A subdirectory can reuse the nearest saved root, including outside Git. Each Git worktree keeps its own selection. Pass `--work-root` to select an exact root, including a separate root nested under a configured directory. The selection contains no role or credential. [Work-root settings and precedence](../architecture/dolt-workspace-contract.md#work-root-selection)

## Inspect or resume work

Begin in read-only mode. For an existing workspace, pass the explicit root to `hive --json workspace doctor --workspace PATH` and `hive --json workspace status --workspace PATH`. An offline status is an observation of local state. Add `--workspace-id UUID --database NAME --port PORT` with the authenticated reader environment for committed identity verification. Use that verified endpoint for subsequent reads. Review the exit status and JSON envelope before using its data. [Workspace status contract](../architecture/dolt-workspace-contract.md#workspace-status)

Use `issue show` for an exact Issue or `issue ready` and `issue blocked` for the configured Area and Project together. An invocation can override either filter. With the complete explicit endpoint and reader environment, the existing single-scope queries remain available. Use `hive --json context resolve` for scoped resumption. Pass its explicit `--workspace PATH` and endpoint flags, the pinned policy checkout, the reviewed Soul Git revision when needed, and the existing actor and role or registered Queen selectors. Use only the bounded result and authorized exact references. Keep management files and private conversation bodies out of runtime context. If a required handoff or directive cannot be resolved, report the gap and pause the affected action. [Configured command coverage](../architecture/dolt-workspace-contract.md#configured-record-commands) · [Context inputs](../development/README.md#v2-current-context) · [Context contract](../architecture/dolt-mvp-contract.md#context-resolution)

Manual operation follows the same guards as the Skill. An inspection or context resumption request leaves the runtime and Claims alone. For authorized work, verify a current execution-scoped Claim and current request-bound evidence before acting. Preserve concise Issue notes and a handoff for the next session. Confirm the exact execution stopped before release, recovery or submission. Use independent review for acceptance. If a commit is ambiguous, inspect the original request and reconcile it before further writes. Only a human-authorized Queen may publish externally under applicable Directives. Workers use authorized external reads and prepare drafts in Hive. If a required contract, tool or authority is unavailable, report it and use only authorized manual inspection within the verified scope. [Workflow and decision contracts](../architecture/dolt-mvp-contract.md#shared-skill-procedure)

Explicitly import only user-selected Markdown for an active Queen. Historical conversation reads and local export are separate from work resumption. Local backups omit conversations by default. To carry conversation history in a backup, explicitly include it at backup time and select it again when restoring to a separate inactive target. [Conversation operations](../development/README.md#import-a-queen-conversation) · [Backup and restore](../development/README.md#create-a-local-workspace-backup)
