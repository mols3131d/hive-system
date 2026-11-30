use super::*;

#[test]
#[ignore = "requires pinned Dolt and HIVE_BOUND_TEST_BIN pointing to the hive unit-test binary"]
fn bound_issue_reads() {
    let workspace = id(1);
    let area = id(2);
    let revision = id(4);
    let issue = id(10);
    let hidden = id(11);
    let second = id(12);
    let claim = id(13);
    let project = id(20);
    let other = id(21);
    let seed = format!(
        "{}
        INSERT INTO areas (id, slug, name, revision) VALUES ('{area}', 'fixture', 'Fixture', '{revision}');
        INSERT INTO projects (id, name, status, revision) VALUES
          ('{project}', 'Assigned', 'active', '{revision}'),
          ('{other}', 'Outside', 'active', '{revision}');
        INSERT INTO issues (id, number, area_id, title, type, status, priority, revision, created_at, updated_at) VALUES
          ('{hidden}', 2, '{area}', 'Outside record', 'epic', 'todo', 1, '{revision}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
          ('{issue}', 1, '{area}', 'Assigned record', 'task', 'in-progress', 0, '{revision}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
          ('{second}', 3, '{area}', 'Second assigned record', 'task', 'todo', 2, '{revision}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6));
        INSERT INTO issue_claims VALUES ('{issue}', '{claim}', 'fixture-holder', UTC_TIMESTAMP(6));
        UPDATE issues SET parent_id = '{hidden}' WHERE id = '{issue}';
        UPDATE issues SET acceptance_criteria = 'Synthetic acceptance' WHERE id = '{second}';
        INSERT INTO project_issues VALUES ('{project}', '{issue}'), ('{other}', '{hidden}'), ('{project}', '{second}');
        UPDATE workspace_counters SET next_value = 4 WHERE name = 'issue_number';",
        empty_seed_sql(CASE_INSENSITIVE)
    );
    let fixture = Fixture::initialize(&seed);
    let root = fixture.root.join("workspace");
    let state_home = fixture.root.join("state");
    let state = state_home.join("hive/v2/workspaces").join(&workspace);
    register_fixture(&fixture, &root, &state);
    let work_root = fixture.root.join("work");
    let settings = work_root.join(".local/hive/hive.yml");
    fs::create_dir_all(settings.parent().unwrap()).unwrap();
    let selection = serde_json::json!({
        "version": 1, "work_root": work_root, "workspace": root,
        "workspace_id": workspace, "area_id": area, "project_id": project
    });
    fs::write(&settings, selection.to_string()).unwrap();
    let listener = TcpListener::bind((HOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    drop(listener);

    let lifecycle = |args: &[&str]| {
        lifecycle_command(&fixture, &root, &state_home)
            .args(args)
            .output()
            .unwrap()
    };
    let start = lifecycle(&[
        "start",
        "--dolt-bin",
        fixture.dolt.to_str().unwrap(),
        "--port",
        &port,
    ]);
    assert!(
        start.status.success(),
        "{}",
        String::from_utf8_lossy(&start.stdout)
    );
    let checks = std::panic::catch_unwind(|| {
        let (reader, password) = fixture_credentials(&state, "reader");
        let mut connection = connect_owned(&state, &port, "reader");
        let baseline = storage_state(&mut connection);
        let command = |binary: &std::ffi::OsStr| {
            let mut command = Command::new(binary);
            command
                .env_clear()
                .env("HOME", fixture.root.join("home"))
                .env("XDG_STATE_HOME", &state_home)
                .env("HIVE_DOLT_USER", &reader)
                .env("HIVE_DOLT_PASSWORD", &password)
                .current_dir(&work_root);
            command
        };
        let test_binary = std::env::var_os("HIVE_BOUND_TEST_BIN").unwrap();
        let bound = command(&test_binary)
            .env("HIVE_TEST_DOLT_PORT", &port)
            .args([
                "--ignored",
                "--exact",
                "session_scope::bound_issue_fixture",
                "--nocapture",
            ])
            .output()
            .unwrap();
        let stdout = String::from_utf8(bound.stdout).unwrap();
        let stderr = String::from_utf8(bound.stderr).unwrap();
        println!(
            "bound test binary exit={:?}\nstdout:\n{stdout}\nstderr:\n{stderr}",
            bound.status.code()
        );
        assert!(bound.status.success());
        let reports: Vec<Value> = stdout
            .lines()
            .filter(|line| line.starts_with('{'))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert!(reports.len() > 25);
        assert!(!stdout.contains(&hidden));
        assert!(!stdout.contains(&other));
        assert!(!stdout.contains(&claim));
        let hidden_reports: Vec<_> = reports
            .iter()
            .filter(|report| report["error"]["code"] == "NOT_FOUND")
            .collect();
        assert_eq!(hidden_reports.len(), 4);
        assert!(hidden_reports.windows(2).all(|pair| pair[0] == pair[1]));
        let successes: Vec<_> = reports
            .iter()
            .filter(|report| report["ok"] == true)
            .collect();
        assert_eq!(successes.len(), 14);
        let mut first_cursor = None;
        for report in successes {
            assert!(report["context"].get("db_commit").is_none());
            if report["command"] == "issue list" {
                let items = report["data"]["items"].as_array().unwrap();
                assert_eq!(items[0]["id"], issue);
                if report["data"]["truncated"] == true {
                    assert_eq!(items.len(), 1);
                    assert!(
                        first_cursor
                            .replace(report["data"]["next_cursor"].as_str().unwrap())
                            .is_none()
                    );
                } else {
                    assert_eq!(items.len(), 2);
                    assert_eq!(items[1]["id"], second);
                    assert_eq!(report["data"]["next_cursor"], Value::Null);
                }
            } else {
                assert_eq!(report["data"]["issue"]["id"], issue);
                assert_eq!(report["data"].as_object().unwrap().len(), 1);
                assert!(report["data"]["issue"].get("parent_id").is_none());
            }
        }

        let other_root = fixture.root.join("other-work");
        let other_settings = other_root.join(".local/hive/hive.yml");
        fs::create_dir_all(other_settings.parent().unwrap()).unwrap();
        let mut other_selection = selection.clone();
        other_selection["work_root"] = serde_json::json!(other_root);
        other_selection["project_id"] = serde_json::json!(other);
        fs::write(&other_settings, other_selection.to_string()).unwrap();
        let page = command(&test_binary)
            .current_dir(&other_root)
            .env("HIVE_TEST_DOLT_PORT", &port)
            .env("HIVE_TEST_ISSUE_CURSOR", first_cursor.unwrap())
            .args([
                "--ignored",
                "--exact",
                "session_scope::fixture::bound_issue_page_and_saved_selection",
                "--nocapture",
            ])
            .output()
            .unwrap();
        println!(
            "bound cursor test binary exit={:?}\nstdout:\n{}\nstderr:\n{}",
            page.status.code(),
            String::from_utf8_lossy(&page.stdout),
            String::from_utf8_lossy(&page.stderr)
        );
        assert!(page.status.success());
        let page_stdout = std::str::from_utf8(&page.stdout).unwrap();
        assert!(!page_stdout.contains(&hidden));
        assert!(!page_stdout.contains(&other));
        let page_reports: Vec<Value> = page_stdout
            .lines()
            .filter(|line| line.starts_with('{'))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(page_reports.len(), 3);
        assert_eq!(page_reports[0]["data"]["items"][0]["id"], second);
        assert_eq!(
            page_reports[0]["data"]["items"].as_array().unwrap().len(),
            1
        );
        assert_eq!(page_reports[0]["data"]["truncated"], false);
        assert_eq!(page_reports[0]["data"]["next_cursor"], Value::Null);
        assert_eq!(page_reports[1]["error"]["code"], "STALE_CURSOR");
        assert_eq!(page_reports[2]["error"]["code"], "UNAUTHORIZED");
        assert_eq!(
            fs::read_to_string(&other_settings).unwrap(),
            other_selection.to_string()
        );

        let installed = std::env::var_os("HIVE_RUNTIME_TEST_BIN")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_hive").into());
        let run = |args: &[&str], expected| -> Value {
            let output = command(&installed)
                .arg("--json")
                .args(args)
                .output()
                .unwrap();
            println!(
                "ordinary binary exit={:?}\nstdout:\n{}\nstderr:\n{}",
                output.status.code(),
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(output.status.code(), Some(expected));
            serde_json::from_slice(&output.stdout).unwrap()
        };
        let ordinary = run(
            &[
                "issue",
                "show",
                &issue,
                "--workspace-id",
                &workspace,
                "--database",
                "db",
                "--port",
                &port,
            ],
            0,
        );
        assert_eq!(ordinary["data"]["issue"]["parent_id"], hidden);
        assert_eq!(ordinary["data"]["claim_id"], claim);
        let ordinary = run(&["--work-root", ".", "issue", "list"], 0);
        assert_eq!(ordinary["data"]["items"][0]["id"], issue);
        let denied = run(
            &[
                "--work-root",
                ".",
                "issue",
                "select",
                &issue,
                "--actor",
                "fixture-actor",
                "--request-id",
                &id(30),
                "--if-match",
                &format!("{issue}={revision}"),
                "--evidence-file",
                "absent.json",
            ],
            7,
        );
        assert_eq!(denied["ok"], false);
        assert_eq!(storage_state(&mut connection), baseline);
        assert_eq!(
            fs::read_to_string(&settings).unwrap(),
            selection.to_string()
        );
        assert!(!state.join("pending-request.json").exists());
        write::exercise(
            &state,
            &work_root,
            &port,
            &mut connection,
            || command(&test_binary),
            &run,
        );
    });
    let stop = lifecycle(&["stop"]);
    if !stop.status.success() {
        eprintln!(
            "Verified stop failed. Preserving disposable fixture at {}",
            fixture.root.display()
        );
        std::mem::forget(fixture);
        panic!("{}", String::from_utf8_lossy(&stop.stdout));
    }
    if let Err(error) = checks {
        std::panic::resume_unwind(error);
    }
}

#[path = "bound_issue/write.rs"]
mod write;
