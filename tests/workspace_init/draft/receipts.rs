//! Only malformed stored payloads make these retries uncertain. Current
//! approvals are checked independently, before historical proof is considered.
use super::*;

#[test]
#[ignore = "requires pinned Dolt, Git, local TCP and Linux pidfds"]
fn draft_incomplete_stored_results_stop_retries() {
    check_receipts("result_json", "{}");
}

#[test]
#[ignore = "requires pinned Dolt, Git, local TCP and Linux pidfds"]
fn draft_incomplete_stored_evidence_stops_retries() {
    check_receipts(
        "workflow_evidence_json",
        r#"{"private":"synthetic-private-field"}"#,
    );
}

fn check_receipts(column: &str, malformed: &str) {
    let d = Device::new("receipts");
    let root = d.fixture.dir("workspace");
    let workspace = seed(&d, &root);
    let cwd = &d.repo;
    let alternate = d.fixture.0.join("alternate.json");
    let other_area = d.fixture.0.join("other-area.json");
    let (requests, next, denied, issue) = with_running(&d, &root, |port| {
        connect(&d, cwd, &root, &workspace, port);
        let mut requests = vec![];
        let mut commit = |file: &File, kind: &str| {
            let approved = file.decision(&d, &status(&d, cwd, QUEEN), kind, "allow");
            let saved = apply(&d, cwd, QUEEN, &[&approved], 0);
            assert_eq!(saved[0]["outcome"], "confirmed");
            requests.push(approved);
            saved[0]["result"].clone()
        };
        let issue = File::open(&d, cwd, &["new", "issue", "--title", "Initial"]);
        // A separate allowed payload reuses the UUID. It must remain a
        // request conflict even if the original result is unreadable.
        let original = fs::read(&issue.path).unwrap();
        issue.edit(|_| {}, "Another payload");
        let other = issue.decision(&d, &status(&d, cwd, QUEEN), "issue.create", "allow");
        fs::rename(other.split_once('=').unwrap().1, &alternate).unwrap();
        issue.edit(|h| h["area_id"] = json!(OTHER_AREA), "");
        let review = d.hive(
            cwd,
            &["draft", "status", "--actor", ACTOR, "--area", OTHER_AREA],
            0,
        );
        let other = issue.decision(&d, &review, "issue.create", "allow");
        fs::rename(other.split_once('=').unwrap().1, &other_area).unwrap();
        fs::write(&issue.path, original).unwrap();
        let denied = issue.decision(&d, &status(&d, cwd, QUEEN), "issue.create", "deny");
        commit(&issue, "issue.create");
        let update = File::open(&d, cwd, &["edit", "issue", ISSUE]);
        update.edit(|_| {}, "Updated Issue body");
        commit(&update, "issue.update");
        let artifact = File::open(&d, cwd, &["new", "artifact", "--title", "Initial"]);
        let created = commit(&artifact, "artifact.create");
        let edit = File::open(
            &d,
            cwd,
            &["edit", "artifact", text(&created["artifact_id"])],
        );
        edit.edit(|_| {}, "Updated Artifact body");
        commit(&edit, "artifact.update");
        let linked = File::open(
            &d,
            cwd,
            &[
                "new",
                "artifact",
                "--title",
                "Evidence",
                "--scope",
                &format!("issue:{ISSUE}"),
            ],
        );
        commit(&linked, "artifact.create-for-issue");

        let batch: Vec<_> = requests.iter().map(String::as_str).collect();
        let replay = apply(&d, cwd, QUEEN, &batch, 0);
        assert!(
            replay
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["outcome"] == "replayed")
        );

        let fresh = File::open(&d, cwd, &["new", "artifact", "--title", "Independent"]);
        let review = status(&d, cwd, QUEEN);
        let next = fresh.decision(&d, &review, "artifact.create", "allow");
        (requests, next, denied, issue)
    });
    let incomplete_path = d.fixture.0.join("incomplete.json");
    fs::write(&incomplete_path, "{}").unwrap();
    let incomplete = format!("{}={}", issue.request, incomplete_path.display());
    let wrong_evidence = format!("{}={}", issue.request, next.split_once('=').unwrap().1);

    // Every receipt in this isolated, stopped store came from the five
    // approved writes above. Keep valid JSON objects and exact fingerprints.
    d.sql(&root, &format!(
        "UPDATE operation_receipts SET {column} = '{malformed}';
         CALL DOLT_COMMIT('-am','Incomplete stored payload','--author','Synthetic <fixture@example.invalid>');"
    ));
    let state = || {
        d.sql(
            &root,
            "SELECT DOLT_HASHOF('HEAD') AS head,
                DOLT_HASHOF_DB('WORKING') AS working, DOLT_HASHOF_DB('STAGED') AS staged,
                (SELECT COUNT(*) FROM operation_receipts) AS receipts",
        )
    };
    let before = state();
    assert_eq!(before["rows"][0]["receipts"], 5);
    let retries = with_running(&d, &root, |_| {
        for input in [&denied, &incomplete, &wrong_evidence] {
            let refusal = apply(&d, cwd, QUEEN, &[input], 7);
            assert_eq!(refusal[0]["error"]["code"], "AUTHORITY_UNVERIFIED");
            assert_eq!(refusal[0]["outcome"], "failed");
        }
        let refused = apply(&d, cwd, DRONE, &[&requests[0]], 6);
        assert_eq!(refused[0]["error"]["code"], "UNAUTHORIZED");
        let original = fs::read(&issue.path).unwrap();
        issue.edit(|_| {}, "Another payload");
        let collision = format!("{}={}", issue.request, alternate.display());
        let conflict = apply(&d, cwd, QUEEN, &[&collision], 5);
        assert_eq!(conflict[0]["error"]["code"], "REQUEST_CONFLICT");

        // Either remaining payload can still prove a different Area.
        issue.edit(|h| h["area_id"] = json!(OTHER_AREA), "");
        let other = format!("{}={}", issue.request, other_area.display());
        let refusal = d.hive(
            cwd,
            &[
                "draft", "apply", "--actor", ACTOR, "--area", OTHER_AREA, "--item", &other,
            ],
            7,
        );
        assert_eq!(refusal["error"]["code"], "AUTHORITY_UNVERIFIED");
        fs::write(&issue.path, original).unwrap();
        requests
            .iter()
            .map(|item| {
                d.command(&d.binary, cwd)
                    .args([
                        "--json", "draft", "apply", "--actor", ACTOR, "--item", item, "--item",
                        &next,
                    ])
                    .output()
                    .unwrap()
            })
            .collect::<Vec<_>>()
    });
    let exits: Vec<_> = retries.iter().map(|r| r.status.code()).collect();
    assert_eq!(exits, [Some(8); 5]);
    for (output, item) in retries.into_iter().zip(&requests) {
        let report = response(output, 8);
        assert_eq!(report["error"]["code"], "COMMIT_UNCERTAIN");
        assert!(!report.to_string().contains("synthetic-private-field"));
        assert!(!report.to_string().contains("fixture-reviewer"));
        let items = &report["context"]["items"];
        assert_eq!(items[0]["request_id"], item.split_once('=').unwrap().0);
        assert_eq!(items[0]["outcome"], "uncertain");
        assert_eq!(items[0]["error"]["code"], "COMMIT_UNCERTAIN");
        assert_eq!(
            items[1],
            json!({"request_id":next.split_once('=').unwrap().0,"outcome":"not_attempted"})
        );
    }
    assert_eq!(state(), before);
}

#[test]
#[ignore = "requires pinned Dolt, Git, local TCP and Linux pidfds"]
fn draft_replays_ordinary_issue_and_artifact_creates() {
    let d = Device::new("ordinary");
    let root = d.fixture.dir("workspace");
    let workspace = seed(&d, &root);
    let cwd = &d.repo;
    let binary = std::env::var_os("HIVE_PREVIOUS_TEST_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| d.binary.clone());
    let body = d.fixture.0.join("ordinary.md");
    fs::write(&body, "Synthetic body\n").unwrap();
    with_running(&d, &root, |port| {
        connect(&d, cwd, &root, &workspace, port);
        for (record, flag, kind, operation) in [
            ("issue", "--type", "task", "issue.create"),
            ("artifact", "--kind", "report", "artifact.create"),
        ] {
            let file = File::open(&d, cwd, &["new", record, "--title", "Ordinary"]);
            file.edit(|_| {}, "Synthetic body\n");
            let review = status(&d, cwd, QUEEN);
            let approved = file.decision(&d, &review, operation, "allow");
            let denied = file.decision(&d, &review, operation, "deny");
            let (_, evidence) = approved.split_once('=').unwrap();
            let output = d
                .command(&binary, cwd)
                .args([
                    "--json",
                    record,
                    "create",
                    flag,
                    kind,
                    "--title",
                    "Ordinary",
                    "--actor",
                    ACTOR,
                    "--request-id",
                    &file.request,
                    "--file",
                    path(&body),
                    "--evidence-file",
                    evidence,
                ])
                .output()
                .unwrap();
            let confirmed = response(output, 0);
            assert_eq!(confirmed["data"]["outcome"], "confirmed");
            let rejected = apply(&d, cwd, QUEEN, &[&denied], 7);
            assert_eq!(rejected[0]["error"]["code"], "AUTHORITY_UNVERIFIED");
            let replay = apply(&d, cwd, QUEEN, &[&approved], 0);
            assert_eq!(replay[0]["outcome"], "replayed");
            assert_eq!(
                replay[0]["confirmed_commit"],
                confirmed["data"]["confirmed_commit"]
            );
            assert_eq!(replay[0]["result"], confirmed["data"]["result"]);
        }
    });
}
