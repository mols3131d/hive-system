use super::*;
use serde_json::json;

#[derive(Clone)]
struct Edit {
    issue: String,
    revision: String,
    request: String,
    body: &'static str,
}

impl Edit {
    fn args(&self, root: &Path, port: Option<&str>) -> Vec<String> {
        let Self {
            issue,
            revision,
            request,
            body,
        } = self;
        let workspace = id(1);
        let area = id(2);
        let actor = "fixture-actor";
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(
                json!([
                    1,
                    "issue.update",
                    workspace,
                    area,
                    issue,
                    actor,
                    revision,
                    [
                        null,
                        format!("{:x}", Sha256::digest(body.as_bytes())),
                        null,
                        null,
                        null
                    ]
                ])
                .to_string()
                .as_bytes()
            )
        );
        let evidence = root.join("bound-update-decision.json");
        let file = root.join("bound-update-body.md");
        fs::write(&file, body).unwrap();
        let now = fixture_now();
        fs::write(
            &evidence,
            json!({
                "decision": "allow",
                "evidence": {
                    "version": 1, "operation": "issue.update", "workspace_id": workspace,
                    "request_id": request, "fingerprint": fingerprint, "actor_ref": actor,
                    "area_id": area, "issue_id": issue, "expected_issue_revision": revision,
                    "authorization_ref": "synthetic-bound-authorization",
                    "evidence_id": "synthetic-bound-decision", "revision": "r1",
                    "source_ref": "fixture-source", "issuer_ref": "fixture-issuer",
                    "valid_from": fixture_timestamp(now - time::Duration::hours(1)),
                    "expires_at": fixture_timestamp(now + time::Duration::hours(1)),
                    "withdrawn": false,
                }
            })
            .to_string(),
        )
        .unwrap();
        let if_match = format!("{issue}={revision}");
        let mut args: Vec<_> = [
            "issue",
            "update",
            issue,
            "--area",
            &area,
            "--actor",
            actor,
            "--if-match",
            &if_match,
            "--request-id",
            request,
            "--evidence-file",
            evidence.to_str().unwrap(),
            "--file",
            file.to_str().unwrap(),
        ]
        .map(str::to_owned)
        .into();
        if let Some(port) = port {
            args.extend(
                [
                    "--workspace",
                    root.parent().unwrap().join("workspace").to_str().unwrap(),
                    "--workspace-id",
                    &workspace,
                    "--database",
                    "db",
                    "--port",
                    port,
                ]
                .map(str::to_owned),
            );
        } else {
            args.extend(["--work-root", "."].map(str::to_owned));
        }
        args
    }
}

pub(super) fn exercise(
    state: &Path,
    root: &Path,
    port: &str,
    connection: &mut Conn,
    test_command: impl Fn() -> Command,
    ordinary: &impl Fn(&[&str], i32) -> Value,
) {
    let invoke = |fixture: &str, args: &[String], exit, final_checks| {
        let name = format!("session_scope::write_fixture::{fixture}");
        let mut child = test_command()
            .args(["--ignored", "--exact", &name, "--nocapture"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        serde_json::to_writer(
            &mut stdin,
            &std::iter::once("hive")
                .chain(std::iter::once("--json"))
                .chain(args.iter().map(String::as_str))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        drop(stdin);
        let output = child.wait_with_output().unwrap();
        let stdout = std::str::from_utf8(&output.stdout).unwrap();
        println!(
            "bound update host fixture [{fixture}] exit={:?}\nstdout:\n{stdout}\nstderr:\n{}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.status.success());
        assert!(stdout.contains(&format!(
            "bound CLI ExitCode(unix_exit_status({exit})), final assignment checks={final_checks}"
        )));
        let report: Value =
            serde_json::from_str(stdout.lines().find(|line| line.starts_with('{')).unwrap())
                .unwrap();
        if exit != 0 {
            assert!(report.get("context").is_none());
            assert!(report.get("data").is_none());
        }
        report
    };

    let pending = state.join("pending-request.json");
    let baseline = storage_state(connection);
    let explicit = Edit {
        issue: id(12),
        revision: id(4),
        request: id(40),
        body: "Synthetic queued body",
    };
    let args = explicit.args(root, Some(port));
    assert_eq!(
        invoke("drone", &args, 6, 0)["error"]["code"],
        "UNAUTHORIZED"
    );
    assert_eq!(
        invoke("missing", &args, 7, 0)["error"]["code"],
        "AUTHORITY_UNVERIFIED"
    );
    let mut title = args.clone();
    title.extend(["--title".to_owned(), "Synthetic blocked title".to_owned()]);
    assert_eq!(
        invoke("queen", &title, 6, 0)["error"]["code"],
        "UNAUTHORIZED"
    );
    let mut actor = args.clone();
    let actor_index = actor.iter().position(|arg| arg == "--actor").unwrap() + 1;
    actor[actor_index] = "other-fixture-actor".to_owned();
    assert_eq!(
        invoke("queen", &actor, 6, 0)["error"]["code"],
        "UNAUTHORIZED"
    );
    let outside = Edit {
        issue: id(11),
        request: id(41),
        ..explicit.clone()
    };
    assert_eq!(
        invoke("queen", &outside.args(root, None), 6, 0)["error"]["code"],
        "UNAUTHORIZED"
    );
    let mut no_evidence = explicit.args(root, Some(port));
    let evidence_index = no_evidence
        .iter()
        .position(|arg| arg == "--evidence-file")
        .unwrap()
        + 1;
    no_evidence[evidence_index] = "missing-approval.json".to_owned();
    assert_eq!(
        invoke("queen", &no_evidence, 7, 0)["error"]["code"],
        "AUTHORITY_UNVERIFIED"
    );
    let tampered = explicit.args(root, Some(port));
    fs::write(
        root.join("bound-update-body.md"),
        "Synthetic altered after approval",
    )
    .unwrap();
    assert_eq!(
        invoke("queen", &tampered, 7, 0)["error"]["code"],
        "AUTHORITY_UNVERIFIED"
    );
    let unapproved = ordinary(
        &no_evidence.iter().map(String::as_str).collect::<Vec<_>>(),
        7,
    );
    assert_eq!(unapproved["error"]["code"], "AUTHORITY_UNVERIFIED");
    let invalid_transition = Edit {
        issue: id(10),
        request: id(45),
        ..explicit.clone()
    };
    assert_eq!(
        invoke("queen", &invalid_transition.args(root, Some(port)), 4, 0)["error"]["code"],
        "INVALID_TRANSITION"
    );
    let stale = Edit {
        revision: id(98),
        request: id(44),
        issue: explicit.issue.clone(),
        ..explicit.clone()
    };
    assert_eq!(
        invoke("queen", &stale.args(root, Some(port)), 5, 0)["error"]["code"],
        "STALE_REVISION"
    );
    assert_eq!(storage_state(connection), baseline);
    assert!(!pending.exists());

    let args = explicit.args(root, Some(port));
    let confirmed = invoke("queen", &args, 0, 1);
    let saved = stored_receipt(connection, &explicit.request);
    let after_confirm = storage_state(connection);
    assert_eq!(confirmed["data"]["outcome"], "confirmed");
    assert_eq!(confirmed["data"]["confirmed_commit"], after_confirm.0);
    let revision = confirmed["data"]["result"]["issue_revision"]
        .as_str()
        .unwrap();
    let configured = Edit {
        issue: explicit.issue.clone(),
        revision: revision.to_owned(),
        request: id(42),
        body: "Synthetic second body",
    };
    let args = configured.args(root, None);
    let configured_result = invoke("overlord", &args, 0, 1);
    assert_eq!(configured_result["data"]["outcome"], "confirmed");
    let after_configured = storage_state(connection);
    assert_ne!(after_configured.0, after_confirm.0);
    let stored_body: String = connection
        .exec_first("SELECT body FROM issues WHERE id = ?", (&explicit.issue,))
        .unwrap()
        .unwrap();
    assert_eq!(stored_body, configured.body);

    let args = explicit.args(root, Some(port));
    let replayed = invoke("queen", &args, 0, 1);
    assert_eq!(replayed["data"]["outcome"], "replayed");
    assert_eq!(
        replayed["data"]["confirmed_commit"],
        confirmed["data"]["confirmed_commit"]
    );
    assert_eq!(replayed["data"]["result"], confirmed["data"]["result"]);
    assert_eq!(stored_receipt(connection, &explicit.request), saved);
    assert_eq!(
        invoke("revoked", &args, 7, 1)["error"]["code"],
        "AUTHORITY_UNVERIFIED"
    );
    let changed = Edit {
        body: "Synthetic conflicting body",
        issue: explicit.issue.clone(),
        request: explicit.request.clone(),
        revision: explicit.revision.clone(),
    };
    assert_eq!(
        invoke("queen", &changed.args(root, Some(port)), 5, 0)["error"]["code"],
        "REQUEST_CONFLICT"
    );
    assert_eq!(storage_state(connection), after_configured);

    let last = Edit {
        issue: explicit.issue,
        revision: configured_result["data"]["result"]["issue_revision"]
            .as_str()
            .unwrap()
            .to_owned(),
        request: id(43),
        body: "Synthetic final assignment body",
    };
    let args = last.args(root, None);
    assert_eq!(
        invoke("revoked", &args, 7, 1)["error"]["code"],
        "AUTHORITY_UNVERIFIED"
    );
    assert_eq!(storage_state(connection), after_configured);
    assert!(!pending.exists());
    assert_eq!(
        invoke("unavailable", &args, 8, 1)["error"]["code"],
        "COMMIT_UNCERTAIN"
    );
    let marker = fs::read(&pending).unwrap();
    assert_eq!(storage_state(connection), after_configured);
    assert_eq!(
        invoke("queen", &args, 8, 0)["error"]["code"],
        "COMMIT_UNCERTAIN"
    );
    assert_eq!(fs::read(&pending).unwrap(), marker);
    assert_eq!(storage_state(connection), after_configured);

    let ordinary = ordinary(&args.iter().map(String::as_str).collect::<Vec<_>>(), 0);
    assert_eq!(ordinary["data"]["outcome"], "confirmed");
    assert!(!pending.exists());
    let count: u64 = connection
        .query_first("SELECT COUNT(*) FROM operation_receipts")
        .unwrap()
        .unwrap();
    assert_eq!(count, 3);
}
