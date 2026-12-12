---
description: "Use when checking for an earlier Hive-provided Skill and removing only a verified local projection."
---

# Retire the old Hive Skill

Hive now uses the [installed CLI](../docs/guides/getting-started.md#install-the-cli) directly. No product Skill or Rulesync generation is required. The repository's [development harness](../docs/DEVELOPMENT.md#agent-assets) is separate.

A CLI upgrade leaves existing host files alone. If you previously installed the Hive-provided `hive-workflow` Skill, review each consumer separately.

1. Identify the original output from your installation record. For Codex the consumer-local path was `.agents/skills/hive-workflow/SKILL.md`. Check other targets and shared outputs before making changes.
2. Compare the entire directory with the reviewed projection from the release you installed. Check for edits, additional files, links and other owners. Keep user-authored Skills, custom copies, symlinks and anything of uncertain origin in place. A matching name alone cannot establish ownership.
3. With the owner's approval, retire only the obsolete Hive input in the consumer's Rulesync configuration, if present. Preserve other inputs, targets, Skills and host settings. Move only the confirmed unmodified Hive directory to a private backup outside discovery paths. Avoid bulk cleanup or regeneration.
4. Start a fresh session and verify that the retired projection is absent and unrelated Skills are intact. If another copy still loads, identify its source separately. Use a clean consumer for the [Codex CLI check](../docs/guides/codex-cli.md).
