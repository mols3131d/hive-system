---
description: "Set up an isolated Codex CLI consumer for Hive and reuse a verified reader endpoint in Bash."
---

# Use Hive with Codex CLI

On Ubuntu WSL2, prepare the [installed Hive CLI and owned runtime](wsl2.md) in the same distro as Codex. Use an approved consumer directory outside the Hive data tree, the system source checkout and external projects. Use a consumer profile with the approved tools and account access. Check the automatically loaded instructions and verify that the host's permissions allow the intended Hive invocation to reach the owned loopback endpoint.

## Install and discover the Skill

Follow the [product Skill installation](../../agents-configs/README.md#install-the-skill) with `codexcli` as the only target and the CLI's reviewed source revision as the input. In a new Codex session started from that consumer directory, find `hive-workflow` in the Skill picker and verify that its path is `.agents/skills/hive-workflow/SKILL.md` under the consumer directory. Invoke `$hive-workflow` with a scoped inspection request. Use the [role guide](getting-started.md#inspect-or-resume-work) for agent invocation markers and the Drone-to-Overlord reporting workflow.

Record the Codex version, discovered Skill path and first observed scoped Hive invocation. Compare against an equivalent consumer without the projection. To reopen a saved session from the same consumer, run `codex resume SESSION_ID` and recheck the latest Hive scope, revision and Claim before continuing. If discovery, authentication or isolation is unavailable, use the [manual inspection workflow](getting-started.md#inspect-or-resume-work). See [harness verification](../../DEVELOPMENT.md#agent-assets) for evidence levels.

## Reuse one reader binding

The optional [Bash reader helper](../../scripts/consumers/codex/reader.bash) is selected by the Codex operator. From the same reviewed source as the installed CLI, copy it to a new path in the Codex consumer. Keep the file beside the local Rulesync configuration.

```bash
source_tree=/absolute/path/to/reviewed/hive-system
consumer=/absolute/path/to/codex-consumer
test ! -e "$consumer/hive-reader.bash" && test ! -L "$consumer/hive-reader.bash" &&
  install -m 600 "$source_tree/scripts/consumers/codex/reader.bash" "$consumer/hive-reader.bash"
```

After starting and verifying the selected runtime, source the helper in the operator's Bash shell. Use the [runbook's launch variables](wsl2.md#start-inspect-and-stop) and the separately selected policy checkout, asset commit, actor and scope. The commands below use the operator workflow. The assigned Queen or Overlord issues the prepared Context with the work assignment. A Drone uses the Context it receives. On `context resolve`, leaf `--role` or an exact Queen `--bot` selects Context content.

```bash
source "$consumer/hive-reader.bash"
hive_bind_reader "$hive" "$ws" "$id" "$db" "$port" "$reader_user" "$reader_file"
hive_read workspace status
hive_read context resolve --policy-root "$policy_root" --asset-commit "$asset_commit" \
  --role drone --actor "$actor" --area "$area" --issue "$issue"
hive_read issue ready --area "$area"
```

The binding lives in the operator's current shell. Each supported read supplies credentials to the selected Hive process and keeps its operation scope and evidence explicit. Rebind with fresh reader credentials after a runtime restart or target change. Use the [role guide](getting-started.md#inspect-or-resume-work) for writes, including the explicit target, current operator decision, expected revision, request ID and Claim checks.
