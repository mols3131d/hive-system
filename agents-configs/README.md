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

The Skill defaults to read-only inspection and context resumption. The host and operator control tool permissions, process isolation and external accounts. To enforce the Queen-only external publication boundary, give workers only the external read permissions they need and verify that the host isolates them from write credentials. Use the [manual workflow](../docs/guides/getting-started.md#inspect-or-resume-work) if the host cannot load the Skill or isolate the required context.

For current CLI role markers and Drone reporting via Artifacts, follow the [role guide](../docs/guides/getting-started.md#inspect-or-resume-work).
