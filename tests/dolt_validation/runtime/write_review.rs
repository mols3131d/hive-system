//! Exercise the operator path with a real CLI. No external decision files.
use super::*;
use serde_json::json;

struct Trial {
    fixture: Fixture,
    binary: PathBuf,
    state: PathBuf,
    port: String,
}

impl Trial {
    fn start() -> Self {
        let fixture = Fixture::initialize(&empty_seed_sql(CASE_INSENSITIVE));
        let state = fixture.root.join("state/hive/v2/workspaces").join(id(1));
        register_fixture(&fixture, &fixture.root.join("workspace"), &state);
        let port = TcpListener::bind((HOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
            .to_string();
        let trial = Self {
            fixture,
            binary: std::env::var_os("HIVE_RUNTIME_TEST_BIN")
                .unwrap_or_else(|| env!("CARGO_BIN_EXE_hive").into())
                .into(),
            state,
            port,
        };
        trial.run(
            &[
                "workspace",
                "start",
                "--dolt-bin",
                trial.fixture.dolt.to_str().unwrap(),
                "--port",
                &trial.port,
            ],
            0,
        );
        trial
    }

    fn run(&self, args: &[&str], exit: i32) -> Value {
        let root = &self.fixture.root;
        let output = Command::new(&self.binary)
            .env_clear()
            .env("HOME", root.join("home"))
            .env("XDG_STATE_HOME", root.join("state"))
            .current_dir(root)
            .args(["--json", "--workspace", "workspace"])
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(exit), "{args:?}: {output:?}");
        assert!(output.stderr.is_empty(), "{output:?}");
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["ok"], exit == 0);
        assert!(!report.to_string().contains("private-source"));
        report
    }

    fn preview(&self, args: &[&str]) -> Value {
        let report = self.run(&[args, &["--preview"]].concat(), 0);
        assert_eq!(report["data"]["outcome"], "preview");
        assert!(report["data"].get("decision").is_none());
        assert!(report["data"].get("evidence").is_none());
        report["data"].clone()
    }

    fn reader(&self) -> Conn {
        connect_owned(&self.state, &self.port, "reader")
    }
}

impl Drop for Trial {
    fn drop(&mut self) {
        if self.state.join("server.json").exists() {
            self.run(&["workspace", "stop"], 0);
        }
    }
}

fn provenance<'a>(from: &'a str, until: &'a str) -> [&'a str; 14] {
    [
        "--authorization",
        "one-op",
        "--issuer-ref",
        "operator",
        "--source-ref",
        "private-source",
        "--evidence-id",
        "decision",
        "--evidence-revision",
        "r1",
        "--valid-from",
        from,
        "--expires-at",
        until,
    ]
}

#[test]
#[ignore = "requires pinned Dolt, local TCP and Linux pidfds"]
fn installed_write_review_binds_one_request_and_leaves_recovery_to_writes() {
    let trial = Trial::start();
    let mut reader = trial.reader();
    let before = storage_state(&mut reader);
    let request = id(50);
    let args = [
        "area",
        "create",
        "--slug",
        "trial",
        "--name",
        "Synthetic Área",
        "--actor",
        "planner",
        "--request-id",
        &request,
    ];
    let workspace = id(1);
    let endpoint = [
        "--workspace-id",
        &workspace,
        "--database",
        "db",
        "--port",
        &trial.port,
    ];
    let explicit = [&args[..], &endpoint].concat();
    let area = trial.preview(&explicit);
    let binding = &area["request"]["binding"];
    assert_eq!(binding["workspace_id"], workspace);
    assert_eq!(binding["request_id"], request);
    assert_eq!(binding["operation"], "area.create");
    assert_eq!(binding["actor_ref"], "planner");
    assert_eq!(binding.get("parent_id"), Some(&Value::Null));
    assert_eq!(binding.get("expected_parent_revision"), Some(&Value::Null));
    assert_eq!(area["request"]["content"]["slug"], "trial");
    assert_eq!(trial.preview(&args), area);
    let review_id = area["review_id"].as_str().unwrap();
    let now = fixture_now();
    let start = fixture_timestamp(now - time::Duration::hours(1));
    let end = fixture_timestamp(now + time::Duration::hours(1));
    let refs = provenance(&start, &end);
    let decision = ["--decision", "allow", "--review-id", review_id];
    let allow = [&decision[..], &refs].concat();
    let other = id(51);
    for (index, change) in [(9, other.as_str()), (7, "other"), (5, "changed")] {
        let mut changed = args;
        changed[index] = change;
        if index == 9 {
            let preview = trial.preview(&changed);
            assert_ne!(preview["review_id"], review_id);
            assert_eq!(
                preview["request"]["binding"]["fingerprint"],
                binding["fingerprint"]
            );
        }
        let result = trial.run(&[&changed[..], &allow].concat(), 7);
        assert_eq!(result["error"]["code"], "AUTHORITY_UNVERIFIED");
    }
    for outcome in ["deny", "withdrawn"] {
        trial.run(
            &[
                &args[..],
                &["--decision", outcome, "--review-id", review_id],
            ]
            .concat(),
            7,
        );
    }
    let expired = fixture_timestamp(now - time::Duration::minutes(10));
    trial.run(
        &[&args[..], &decision, &provenance(&start, &expired)].concat(),
        7,
    );
    trial.run(&[&args[..], &decision].concat(), 2);
    trial.run(
        &[&args[..], &["--preview", "--evidence-file", "unused"]].concat(),
        2,
    );
    trial.run(
        &[&args[..], &["--preview", "--workspace-id", &other]].concat(),
        7,
    );
    assert_eq!(before, storage_state(&mut reader));
    let marker = trial.state.join("pending-request.json");
    assert!(!marker.exists());
    let written = trial.run(&[&explicit[..], &allow].concat(), 0);
    assert_eq!(written["data"]["outcome"], "confirmed");
    let receipt = stored_receipt(&mut reader, &request);
    assert_eq!(receipt.2, binding["fingerprint"]);
    let evidence: Value = serde_json::from_str(&receipt.6).unwrap();
    assert_eq!(evidence["source_ref"], "private-source");
    assert_eq!(evidence.get("parent_id"), Some(&Value::Null));
    assert_eq!(evidence.get("expected_parent_revision"), Some(&Value::Null));

    // Simulate a crash between durable commit and marker removal.
    let committed = storage_state(&mut reader);
    let mut prior = trial.reader();
    let session = prior
        .query_first::<u64, _>("SELECT CONNECTION_ID()")
        .unwrap()
        .unwrap();
    drop(prior);
    wait_for_session_exit(&mut reader, session);
    record_intent(
        &trial.state,
        &json!({
            "version": 4, "kind": "area.create", "workspace_id": workspace,
            "launch_nonce": launch_nonce(&trial.state), "session_id": session,
            "request_id": request, "base_commit": receipt.4, "fingerprint": receipt.2,
            "area_id": written["data"]["result"]["area_id"],
            "receipt_digest": format!("{:x}", Sha256::digest(json!(receipt).to_string())),
        }),
    );
    let intent = fs::read(&marker).unwrap();
    trial.run(&[&args[..], &["--preview"]].concat(), 7);
    assert_eq!(fs::read(&marker).unwrap(), intent);
    assert_eq!(storage_state(&mut reader), committed);
    let replay = trial.run(&[&args[..], &allow].concat(), 0);
    assert_eq!(replay["data"]["outcome"], "replayed");
    assert_eq!(replay["data"]["confirmed_commit"], committed.0);
    assert_eq!(replay["data"]["result"], written["data"]["result"]);
    assert!(!marker.exists());
    assert_eq!(storage_state(&mut reader), committed);

    let project = [
        "project",
        "create",
        "--name",
        "Trial",
        "--actor",
        "planner",
        "--request-id",
        &other,
    ];
    let preview = trial.preview(&project);
    assert_eq!(preview, trial.preview(&[&project[..], &endpoint].concat()));
    assert_eq!(
        preview["request"]["binding"].get("membership"),
        Some(&Value::Null)
    );
    assert!(
        preview["request"]["binding"]
            .get("slug_assignment")
            .is_none()
    );
    let project_id = preview["review_id"].as_str().unwrap();
    let write = [
        &project[..],
        &["--decision", "allow", "--review-id", project_id],
        &refs,
    ]
    .concat();
    trial.run(
        &[&["--agent", "--agent-role", "queen"][..], &write].concat(),
        6,
    );
    assert_eq!(storage_state(&mut reader), committed);
    assert_eq!(trial.run(&write, 0)["data"]["outcome"], "confirmed");
    assert_eq!(
        stored_receipt(&mut reader, &other).2,
        preview["request"]["binding"]["fingerprint"]
    );
    let counts: (u64, u64, u64, u64) = reader
        .query_first(
            "SELECT (SELECT COUNT(*) FROM areas), (SELECT COUNT(*) FROM projects),
         (SELECT COUNT(*) FROM project_issues), (SELECT COUNT(*) FROM operation_receipts)",
        )
        .unwrap()
        .unwrap();
    assert_eq!(counts, (1, 1, 0, 2));
}
