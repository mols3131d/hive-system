---
description: "Follow to create, resume, review or deliver a Hive work bundle and retain only useful artifacts."
---

# Get started with Hive

Choose the Hive data workspace and its reviewed policy revision independently of the project you are editing. Keep the CLI, data and optional agent assets in explicitly authorized local destinations outside external projects.

## Install the CLI

For a user-wide Cargo install from GitHub on Ubuntu WSL2, see [Install the CLI](install-cli.md). For an isolated installation tied to your reviewed policy and workspace procedure, use the steps below.

On Ubuntu WSL2, follow the [installation and runtime runbook](wsl2.md) for tool preparation, verified installation, workspace reuse, and an independent restore.

Use a reviewed Hive system revision and its locked Rust dependencies. For the owned v2 runtime and guarded writes, use Linux on a supported local filesystem with procfs and verified Dolt 2.7.6. Check the [runtime requirements and workspace layout](../architecture/dolt-workspace-contract.md) before using a workspace. From the reviewed checkout, select an explicit, user-owned installation root outside the system and external project trees:

```sh
cargo install --locked --path . --root /absolute/path/to/hive-install
/absolute/path/to/hive-install/bin/hive --version
/absolute/path/to/hive-install/bin/hive workspace doctor --help
```

Record the reviewed source revision with the binary version. Use the installed executable by absolute path or through a user-selected `PATH`. Installation and workspace initialization, registration and runtime start are separate actions. Use the [bootstrap procedure](cli-verification.md#dolt-workspace-initialization) only for an explicitly authorized new workspace. The [v2 Skill](../../agents-configs/README.md#install-the-skill) is optional and uses the same CLI.

For Codex sessions, follow the [consumer setup and native discovery steps](codex-cli.md), including the optional Bash reader helper for repeated scoped reads.

## Review one write as an operator

On Linux, start with the registered running workspace. A root Area and a Project need no existing work-root selection. Use the following Bash examples separately. Set `hive` to the installed CLI, `workspace` to the local data root and `actor` to the actual workflow actor. Choose one fresh UUID per intended change and retain it through retries. Keep the inputs and preview private.

```bash
change=(area create --slug trial --name Trial --actor "$actor" --request-id "$area_request")
"$hive" --workspace "$workspace" "${change[@]}" --preview
```

Check the workspace UUID, operation, actor, request ID, exact scope, expected revisions, content and effect. A root has null parent and expected parent revision. Preview verifies the selected runtime and normalizes the request. It grants nothing and does not check whether the change will succeed. Save the inspected `review_id` in a shell variable of the same name or read `data.review_id` from the same `--json` result. Keep that value with the original arguments. The receipt fingerprint alone excludes the request ID.

Only an authorized operator or trusted host can declare a current decision. For a refusal or withdrawal, stop or supply `--review-id "$review_id" --decision deny` or `--decision withdrawn` with that ID. Both return `AUTHORITY_UNVERIFIED` and leave no decision record. Hive does not manage revocation. If allowing this exact change, supply nonsecret references for the authorization, evidence and revision, source and issuer, plus an RFC 3339 validity interval. The following command **executes the write**.

```bash
"$hive" --json --workspace "$workspace" "${change[@]}" \
  --review-id "$review_id" --decision allow \
  --authorization "$authorization" --evidence-id "$evidence_id" \
  --evidence-revision "$revision" --source-ref "$source" --issuer-ref "$issuer" \
  --valid-from "$valid_from" --expires-at "$expires_at"
```

Check the result and retain the Area ID and revision. Repeat the review and decision with new inputs for the Project. This creates no slug or membership.

```bash
change=(project create --name Trial --actor "$actor" --request-id "$project_request")
"$hive" --workspace "$workspace" "${change[@]}" --preview
```

Keep using `--evidence-file PATH` for existing decisions. Choose just one of preview, inline decision and evidence file. Agent invocations retain their role restrictions and cannot use inline decisions. Host identity and permissions remain the operator's responsibility. Supply only nonsecret metadata on the command line, which can appear in shell history and process listings.

If interrupted, preview refuses a pending writer and never runs recovery. Retry the original command with the retained review ID and current decision or matching evidence file. The writer reconciles before publishing and returns the original result on replay. If proof is unavailable, stop and follow [workspace recovery](../architecture/dolt-workspace-contract.md#workspace-start-stop-and-recovery). Never change the request ID to bypass uncertainty.

### Carry a review through an Issue

Repeat the preview and explicit decision separately for each row below. Use a fresh request ID for each change. Use either the same registered workspace and explicit selectors or a [saved work root](#select-a-work-root). Run configured calls inside that work root, even when passing `--work-root`. Read each input file locally before deciding. Preview identifies exact bytes with SHA-256 and omits the body. A line-ending change requires a new review. Treat content digests as private too.

| Command | Inputs to verify |
| --- | --- |
| `issue create` | Owning Area, type, title and optional file. An omitted body differs from an empty file. |
| `issue update` | Exact Issue revision and edits, including `--acceptance-file` before selection. |
| `issue select` | Backlog Issue with criteria and the revision returned by the update. |
| `project add-issue` | Project, Issue, owning Area and both `--if-match ID=REV` pairs. Keep the new Issue revision from `data.result.membership.issue_revision`. |
| `artifact create` | Kind, title and Markdown file. To share a brief or result, use the direct Area and its latest revision. Retain the returned Artifact ID, Artifact revision and new Area revision. |
| `artifact update` | Artifact ID and revision, matching direct Area if linked, and replacement file. Links remain unchanged. |
| `issue claim` | Exact todo Issue revision and execution holder. Retain the returned Claim ID. |
| `issue note` | Active Claim, holder as actor, kind and file. Record progress and handoff separately, advancing the Issue revision each time. |
| `issue release` | Stopped Claim, holder as actor, stop proof and reason. Replacement execution needs a fresh Claim. |
| `issue submit` | Stopped Claim, holder as actor, stop proof, result file and distinct result evidence reference. Retain the submission transition ID. |
| `issue accept` | Submission ID, current review revision, independent outcome file and any cancelled child acknowledgements. |

Each Artifact publication needs its own decision. For delegated creation, continue to supply the saved reference via `--evidence-file` and current `--delegation-source` separately. Inline decisions cannot use a delegation source.

Use `data.result.issue_revision` after each Issue write. For example, preview a handoff after progress with the latest revision.

```bash
change=(issue note "$issue_id" --area "$area_id" --kind handoff --file "$handoff" \
  --actor "$holder" --claim "$claim_id" --if-match "$issue_id=$issue_revision" \
  --request-id "$handoff_request")
"$hive" --workspace "$workspace" "${change[@]}" --preview
```

For release or submission, provide `--stop-evidence REF --stop-source-ref REF --stopped-at TIME` on both calls. Use the actual RFC 3339 observation after acquisition of that Claim. Never infer stopped execution from a session event. For acceptance, the independent reviewer must first assess the submission. Include `--reviewer-ref REF --reviewed-at TIME --approval REF` on both calls. Use the actual RFC 3339 review time. The reviewer matches the actor and issuer and must differ from the submitter and previous holder. Use the approval reference as `--authorization`. Preserve timestamp precision. See the [workflow contract](../architecture/dolt-mvp-contract.md#1-context-and-authorization) for evidence ownership.

## Select a work root

From the intended project or linked worktree on Linux, select an already running, registered workspace. Starting the workspace and selecting a work scope are separate steps. [WSL2 runtime procedure](wsl2.md#start-inspect-and-stop)

For readable setup, create a private `hive/scope-bindings.yml` under your absolute `XDG_CONFIG_HOME` or `~/.config`. Use the workspace UUID from `workspace status`, the canonical data root, and the shared Project slug from `project list`. A Project without a slug can be selected by its exact UUID. To enable shared slugs and assign the first one to an existing Project, follow the [WSL2 procedure](wsl2.md#assign-a-shared-project-slug). This example uses a synthetic UUID and path.

```yaml
version: 1
workspaces:
  - alias: example-work
    workspace_id: 01900000-0000-7000-8000-000000000001
    root: /home/example/hive-data/work
```

```sh
hive config setup --workspace-slug example-work --area team/dogfooding --project data-kit
hive --json config show --scope work-root --verify-runtime
hive --json issue ready
```

To use the same selection in another worktree, export it to a new private file from the configured root. Apply it explicitly from the destination worktree. The destination needs a local binding for the exported workspace UUID and a verified active runtime. Each device chooses its own Workspace alias. Use the same committed Project slug on both devices.

```sh
hive config export --destination "$scope_file"
cd "$destination_worktree"
hive config setup --from-file "$scope_file"
```

The file carries the selected UUIDs. To move data, use the separate [backup and inactive restore procedure](wsl2.md#back-up-and-restore-separately). Existing inactive restores require separate authority handling before a runtime can start.

Existing path-based setup remains available with the full endpoint. Existing settings remain usable in the original worktree.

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

Begin with operator inspection. Use `hive --json workspace doctor --workspace PATH` and `hive --json workspace status --workspace PATH`. Offline status observes local state. For committed identity verification, add `--workspace-id UUID --database NAME --port PORT` with the authenticated reader environment. Review the exit status and JSON envelope before using any result. [Workspace status contract](../architecture/dolt-workspace-contract.md#workspace-status)

### Choose the role for each call

Put `--agent` before the command for agent work. It selects Drone unless the invocation also supplies `--agent-role queen` or `--agent-role overlord`. The user assigns Queen. The user or an assigned Queen explicitly assigns Overlord. A child agent without its own assignment uses `--agent` and works as a Drone. Delegation carries no automatic inheritance of the parent's role. Use only the assigned role on each call and keep the marker on agent calls. A call with neither selector uses the existing operator workflow. A role without the marker, an empty or unsupported explicit role, and repeated role options are errors.

Queen, Overlord, and Drone can read Projects, Issues, and Artifacts and write Artifacts with the applicable approvals. Queen can write Projects. Queen and Overlord can write Issues. Work-root and explicit selectors choose the working context, independently of the invocation role. [Role policy](https://github.com/mols3131d/hive-system/issues/132#issuecomment-7302008004) · [Configured command coverage](../architecture/dolt-workspace-contract.md#configured-record-commands)

### Publish a work brief and assign the Drone

Use a configured work root and its verified running workspace. Set `hive` to the installed executable, `work_root` to the configured root, and `issue_id` and `area_id` to the exact Issue and its owning Area.

The assigned Queen or Overlord reviews the authorized inputs and writes a brief covering the objective, constraints, and expected evidence. Use only material suitable for readers of the existing Area Artifact. Keep restricted bodies, approval evidence, and credentials out of the brief. The brief is a work record the Drone can read. Standard Context and request approval follow their own procedures.

This example uses the assigned Overlord to publish the brief. Obtain a current request-bound Artifact create decision and set `overlord_actor`, `brief_title`, `brief_file`, `brief_request_id`, and `brief_decision` to the approved values. Set `area_revision` to the current Area revision used by that decision.

```sh
"$hive" --json --agent --agent-role overlord --work-root "$work_root" \
  artifact create --area "$area_id" --if-match "$area_id=$area_revision" \
  --kind report --title "$brief_title" --file "$brief_file" --actor "$overlord_actor" \
  --request-id "$brief_request_id" --evidence-file "$brief_decision"
```

After confirmation, the assigned Queen or Overlord designates the brief and assigns the work through the host. Give the Drone the returned `data.result.artifact_id`, exact `area:AREA_UUID` scope, Issue ID, and work instructions. The Drone uses only the designated brief and must leave brief selection and requests to its Queen or Overlord. If any required handoff detail is missing, report the gap and pause work. Follow the same rule when [resolving Context as an operator](#resolve-context-as-an-operator). Set `brief_id` to the confirmed Artifact ID and read the brief within the supplied direct Area scope.

```sh
"$hive" --json --agent --work-root "$work_root" \
  artifact show "$brief_id" --scope "area:$area_id"
```

### Record and review an Artifact

The Drone reads the assigned Issue. For planning, `issue ready` and `issue blocked` use the configured Area and Project together unless the call overrides those filters.

```sh
"$hive" --json --agent --work-root "$work_root" issue show "$issue_id"
```

The Drone records results and verification evidence in Markdown. Use the current Area revision as `area_revision`, accounting for the revision returned by the brief publication. Obtain a separate current request-bound decision for this exact Artifact create and use the approved actor, title, file content, Area revision and request ID. Set `drone_actor`, `report_title`, `report_file`, `report_request_id` and `report_decision` to those values.

```sh
"$hive" --json --agent --work-root "$work_root" artifact create \
  --area "$area_id" --if-match "$area_id=$area_revision" \
  --kind report --title "$report_title" --file "$report_file" --actor "$drone_actor" \
  --request-id "$report_request_id" --evidence-file "$report_decision"
```

After confirmation, hand `data.result.artifact_id` and the exact `area:AREA_UUID` scope to the assigned Overlord along with the Issue ID. The Overlord sets `artifact_id` to the returned ID and reads the body within that direct Area scope.

```sh
"$hive" --json --agent --agent-role overlord --work-root "$work_root" \
  artifact show "$artifact_id" --scope "area:$area_id"
```

To update an eligible Issue body after review, the Overlord first refreshes the Issue revision.

```sh
"$hive" --json --agent --agent-role overlord --work-root "$work_root" \
  issue show "$issue_id"
```

Obtain a separate current decision for the exact Issue update, including the replacement file content. A body edit requires a backlog or todo Issue. A todo Issue also needs nonblank acceptance criteria. Set `issue_revision` to the reviewed current revision and use the approved `overlord_actor`, `issue_body_file`, `update_request_id` and `update_decision`.

```sh
"$hive" --json --agent --agent-role overlord --work-root "$work_root" \
  issue update "$issue_id" --area "$area_id" --if-match "$issue_id=$issue_revision" \
  --file "$issue_body_file" --actor "$overlord_actor" \
  --request-id "$update_request_id" --evidence-file "$update_decision"
```

The report supplies evidence for review. Issue writes still require their own current approval and expected revision. Claim-dependent actions require the exact current execution-scoped Claim and holder. Release, recovery and submission require the applicable stop evidence, and acceptance requires independent review. Preserve the original request and reconcile an uncertain commit through the authorized operator workflow before further writes. Drone records progress in Artifacts. Issue Claim, note and submit operations require an authorized Queen or Overlord and the existing workflow guards. Only a human-authorized Queen may publish externally under applicable Directives. Workers use authorized external reads and prepare drafts in Hive. [Workflow and decision contracts](../architecture/dolt-mvp-contract.md#shared-skill-procedure)

### Resolve Context as an operator

The assigned Queen or Overlord is responsible for issuing Context and directing or assigning the work. A Drone uses the Context it receives and leaves Context selection and requests to its Queen or Overlord. To prepare that Context with the current CLI, the authorized operator runs `hive --json context resolve` and provides the authorized result for the handoff. Agent calls to `context resolve` are currently unavailable. The operator command’s leaf `--role` or exact registered Queen `--bot` selects Context content. Supply the configured work root or the explicit workspace and endpoint, pinned policy checkout, reviewed asset Git commit, actor and exact scope. To [resume from the work root and Issue](cli-verification.md#resume-from-the-work-root-and-issue), have the operator discover the current candidates before requesting exact disclosure. Context resumption is read-only and preserves the runtime and Claims. Use the bounded result and authorized exact references. Keep management files and private conversation bodies out of runtime context. If a required handoff or directive cannot be resolved, report the gap and pause the affected action. [Context inputs](cli-verification.md#v2-current-context) · [Context contract](../architecture/dolt-mvp-contract.md#context-resolution)

Explicitly import only user-selected Markdown for an active Queen. Historical conversation reads and local export are separate from work resumption. Local backups omit conversations by default. To carry conversation history in a backup, explicitly include it at backup time and select it again when restoring to a separate inactive target. [Conversation operations](cli-verification.md#import-a-queen-conversation) · [Backup and restore](cli-verification.md#create-a-local-workspace-backup)
