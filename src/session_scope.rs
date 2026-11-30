//! Private test boundary for the proposed host assignment contract.
use std::cell::RefCell;
use std::ffi::OsString;
use std::process::ExitCode;
use std::rc::Rc;

use crate::cli::{self, Command, ContextRole, IssueCommand};
use crate::error::{ErrorCode, HiveError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Operation {
    List,
    Show,
    UpdateBody,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Execution<'a> {
    actor: &'a str,
    role: ContextRole,
    execution: &'a str,
    workspace: &'a str,
    project: &'a str,
}

#[derive(Clone, Copy)]
struct Call<'a> {
    execution: Execution<'a>,
    assignment_generation: u64,
    operation: Operation,
}

#[derive(Clone, Copy)]
struct Assignment<'a> {
    execution: Execution<'a>,
    generation: u64,
    expires_at: u64,
    revoked: bool,
    operations: &'a [Operation],
}

// The harness supplies both inputs independently. A real adapter would need to
// authenticate the invoking execution before supplying it to this contract.
fn verify(
    call: &Call<'_>,
    current: Result<Option<&Assignment<'_>>, ()>,
    now: u64,
) -> Result<(), HiveError> {
    let assignment = current.map_err(|()| unverified())?.ok_or_else(unverified)?;
    if assignment.revoked
        || now >= assignment.expires_at
        || call.assignment_generation != assignment.generation
        || call.execution != assignment.execution
    {
        return Err(unverified());
    }
    if !assignment.operations.contains(&call.operation) {
        return Err(denied());
    }
    Ok(())
}

type FinalCheck = Rc<dyn Fn() -> Result<(), HiveError>>;

#[derive(Clone)]
pub(crate) struct Scope {
    pub(crate) workspace: String,
    pub(crate) project: String,
    pub(crate) execution: String,
    pub(crate) generation: u64,
    final_check: Option<FinalCheck>,
}

impl Scope {
    pub(crate) fn verify_before_return_or_commit(&self) -> Result<(), HiveError> {
        self.final_check.as_ref().ok_or_else(unverified)?()
    }

    pub(crate) fn check_workspace(&self, workspace: &str) -> Result<(), HiveError> {
        if workspace == self.workspace {
            Ok(())
        } else {
            Err(denied())
        }
    }
}

// This fixture slice admits single memberships only. Other membership
// shapes are outside the bound experiment.
pub(crate) fn single_project(commit: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM project_issues AS OF '{commit}' AS assigned \
     WHERE CAST(assigned.issue_id AS BINARY) = CAST(i.id AS BINARY) \
     AND CAST(assigned.project_id AS BINARY) = ?) \
     AND NOT EXISTS (SELECT 1 FROM project_issues AS OF '{commit}' AS other \
     WHERE CAST(other.issue_id AS BINARY) = CAST(i.id AS BINARY) \
     AND CAST(other.project_id AS BINARY) <> ?)"
    )
}

thread_local! {
    static SCOPE: RefCell<Option<Scope>> = const { RefCell::new(None) };
}

pub(crate) fn scope() -> Option<Scope> {
    SCOPE.with(|scope| scope.borrow().clone())
}

pub(crate) fn denied() -> HiveError {
    HiveError::new(
        ErrorCode::Unauthorized,
        "The Issue operation is outside the verified session scope.",
    )
}

fn unverified() -> HiveError {
    HiveError::new(
        ErrorCode::AuthorityUnverified,
        "The current session assignment could not be verified.",
    )
}

fn invoke(
    args: Vec<OsString>,
    call: &Call<'_>,
    current: Result<Option<&Assignment<'_>>, ()>,
    now: u64,
) -> ExitCode {
    invoke_with_final(args, call, current, now, None)
}

fn invoke_with_final(
    args: Vec<OsString>,
    call: &Call<'_>,
    current: Result<Option<&Assignment<'_>>, ()>,
    now: u64,
    final_check: Option<FinalCheck>,
) -> ExitCode {
    let invocation = match cli::parse_args(args) {
        Ok(invocation) => invocation,
        Err(_) => {
            return crate::output::failure(
                cli::Format::Json,
                None,
                None,
                HiveError::new(
                    ErrorCode::InvalidArgument,
                    "The bound invocation could not be parsed.",
                ),
            );
        }
    };
    let operation = match &invocation.command {
        Command::Issue(IssueCommand::List(_)) => Some(Operation::List),
        Command::Issue(IssueCommand::Show(_)) => Some(Operation::Show),
        Command::IssueUpdate(update)
            if call.execution.role != ContextRole::Drone
                && update.actor == call.execution.actor
                && update.file.is_some()
                && update.title.is_none()
                && update.acceptance_file.is_none()
                && update.priority.is_none()
                && update.hold.is_none()
                && !update.clear_hold
                && final_check.is_some() =>
        {
            Some(Operation::UpdateBody)
        }
        _ => None,
    };
    let result = if operation != Some(call.operation)
        || invocation
            .common
            .project
            .as_ref()
            .is_some_and(|id| id.as_str() != call.execution.project)
    {
        Err(denied())
    } else {
        verify(call, current, now)
    };
    if let Err(error) = result {
        return crate::output::failure(
            invocation.common.format.unwrap_or_default(),
            Some(&invocation.command_name),
            None,
            error,
        );
    }

    struct ResetScope;
    impl Drop for ResetScope {
        fn drop(&mut self) {
            SCOPE.with(|scope| *scope.borrow_mut() = None);
        }
    }

    SCOPE.with(|scope| {
        let mut active = scope.borrow_mut();
        assert!(active.is_none());
        *active = Some(Scope {
            workspace: call.execution.workspace.to_owned(),
            project: call.execution.project.to_owned(),
            execution: call.execution.execution.to_owned(),
            generation: call.assignment_generation,
            final_check,
        });
    });
    let _reset = ResetScope;
    crate::dispatch(invocation)
}

#[test]
fn bound_entry_rejects_non_read_dispatch() {
    let execution = Execution {
        actor: "fixture-actor",
        role: ContextRole::Drone,
        execution: "fixture-execution",
        workspace: "fixture-workspace",
        project: "fixture-project",
    };
    let assignment = Assignment {
        execution,
        generation: 1,
        expires_at: 100,
        revoked: false,
        operations: &[Operation::List],
    };
    let call = Call {
        execution,
        assignment_generation: 1,
        operation: Operation::List,
    };
    assert_eq!(
        invoke(
            ["hive", "--json", "workspace", "doctor", "--workspace", "."]
                .map(OsString::from)
                .into(),
            &call,
            Ok(Some(&assignment)),
            10
        ),
        ExitCode::from(6)
    );
    assert!(scope().is_none());
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "run through the isolated Dolt bound_issue_reads integration fixture"]
fn bound_issue_fixture() {
    use fixture::id;

    // The fixture process provides only regular endpoint inputs. The current
    // assignment and calling execution are created in this test process.
    let port = std::env::var("HIVE_TEST_DOLT_PORT").unwrap();
    let workspace = id(1);
    let project = id(20);
    let outside = id(21);
    let issue = id(10);
    let outside_issue = id(11);
    let nonexistent = id(99);
    let explicit = [
        "--workspace-id",
        &workspace,
        "--database",
        "db",
        "--port",
        &port,
    ];
    let all_reads = [Operation::List, Operation::Show];
    let mut execution = Execution {
        actor: "fixture-actor",
        role: ContextRole::Drone,
        execution: "fixture-execution",
        workspace: &workspace,
        project: &project,
    };
    let run = |case,
               options: &[&str],
               command: &[&str],
               call: Call<'_>,
               assignment: Result<Option<Assignment<'_>>, ()>,
               now,
               expected| {
        let args = ["hive", "--json"]
            .into_iter()
            .chain(command.iter().copied())
            .chain(options.iter().copied())
            .map(OsString::from)
            .collect();
        let status = invoke(
            args,
            &call,
            assignment
                .as_ref()
                .map(|value| value.as_ref())
                .map_err(|_| ()),
            now,
        );
        println!("case {case}: {status:?}");
        assert_eq!(status, ExitCode::from(expected), "{case}");
        assert!(scope().is_none());
    };
    let list = ["issue", "list", "--all", "--limit", "2"];
    let show = ["issue", "show", &issue];
    for (role, name) in [
        (ContextRole::Queen, "queen"),
        (ContextRole::Overlord, "overlord"),
        (ContextRole::Drone, "drone"),
    ] {
        execution.role = role;
        let assignment = Assignment {
            execution,
            generation: 1,
            expires_at: 100,
            revoked: false,
            operations: &all_reads,
        };
        for (options, operation, command) in [
            (&explicit[..], Operation::List, &list[..]),
            (&explicit[..], Operation::Show, &show[..]),
            (
                &["--work-root", "."][..],
                Operation::List,
                &["issue", "list", "--limit", "2"][..],
            ),
            (
                &["--work-root", "."][..],
                Operation::Show,
                &["issue", "show", "#1"][..],
            ),
        ] {
            let call = Call {
                execution,
                assignment_generation: 1,
                operation,
            };
            run(name, options, command, call, Ok(Some(assignment)), 10, 0);
        }
    }

    let assignment = Assignment {
        execution,
        generation: 1,
        expires_at: 100,
        revoked: false,
        operations: &all_reads,
    };
    let list_call = || Call {
        execution,
        assignment_generation: 1,
        operation: Operation::List,
    };
    let show_call = || Call {
        operation: Operation::Show,
        ..list_call()
    };
    for selector in [
        &outside_issue.as_str(),
        &"#2",
        &nonexistent.as_str(),
        &"#99",
    ] {
        run(
            "hidden or absent",
            &explicit,
            &["issue", "show", selector],
            show_call(),
            Ok(Some(assignment)),
            10,
            3,
        );
    }
    run(
        "project override",
        &explicit,
        &["issue", "list", "--project", &outside],
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
    run(
        "configured project override",
        &["--work-root", "."],
        &["issue", "list", "--project", &outside],
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
    run(
        "workspace assertion",
        &[
            "--workspace-id",
            &nonexistent,
            "--database",
            "db",
            "--port",
            &port,
        ],
        &list,
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
    for (case, current, now, expected) in [
        ("expired", Ok(Some(assignment)), 100, 7),
        (
            "revoked",
            Ok(Some(Assignment {
                revoked: true,
                ..assignment
            })),
            10,
            7,
        ),
        ("empty assignment", Ok(None), 10, 7),
        ("verifier unavailable", Err(()), 10, 7),
        (
            "grant missing",
            Ok(Some(Assignment {
                operations: &[Operation::Show],
                ..assignment
            })),
            10,
            6,
        ),
    ] {
        run(case, &explicit, &list, list_call(), current, now, expected);
    }
    for wrong in [
        Execution {
            actor: "different-actor",
            ..execution
        },
        Execution {
            role: ContextRole::Queen,
            ..execution
        },
        Execution {
            execution: "different-execution",
            ..execution
        },
        Execution {
            workspace: &nonexistent,
            ..execution
        },
        Execution {
            project: &outside,
            ..execution
        },
    ] {
        run(
            "assignment mismatch",
            &explicit,
            &list,
            Call {
                execution: wrong,
                ..list_call()
            },
            Ok(Some(assignment)),
            10,
            7,
        );
    }
    let resumed = Assignment {
        generation: 2,
        ..assignment
    };
    run(
        "stale generation",
        &explicit,
        &list,
        list_call(),
        Ok(Some(resumed)),
        10,
        7,
    );
    run(
        "resumed",
        &explicit,
        &list,
        Call {
            assignment_generation: 2,
            ..list_call()
        },
        Ok(Some(resumed)),
        10,
        0,
    );
    run(
        "first page",
        &explicit,
        &["issue", "list", "--all", "--limit", "1"],
        list_call(),
        Ok(Some(assignment)),
        10,
        0,
    );
    run(
        "invalid cursor",
        &explicit,
        &["issue", "list", "--all", "--cursor", "1.invalid"],
        list_call(),
        Ok(Some(assignment)),
        10,
        5,
    );
    run(
        "operation mismatch",
        &explicit,
        &show,
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
    run(
        "excluded readiness",
        &explicit,
        &["issue", "ready", "--all"],
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
    run(
        "excluded setup",
        &["--work-root", "."],
        &["config", "setup"],
        list_call(),
        Ok(Some(assignment)),
        10,
        6,
    );
}

#[cfg(target_os = "linux")]
mod fixture {
    use super::*;

    pub(super) fn id(number: u32) -> String {
        format!("01900000-0000-7000-8000-{number:012x}")
    }

    #[test]
    #[ignore = "run through the isolated Dolt bound_issue_reads integration fixture"]
    fn bound_issue_page_and_saved_selection() {
        let port = std::env::var("HIVE_TEST_DOLT_PORT").unwrap();
        // This value is only forwarded as an ordinary CLI cursor argument.
        let cursor = std::env::var("HIVE_TEST_ISSUE_CURSOR").unwrap();
        let workspace = id(1);
        let project = id(20);
        let execution = Execution {
            actor: "fixture-actor",
            role: ContextRole::Drone,
            execution: "fixture-execution",
            workspace: &workspace,
            project: &project,
        };
        let assignment = Assignment {
            execution,
            generation: 1,
            expires_at: 100,
            revoked: false,
            operations: &[Operation::List],
        };
        let run = |args: &[&str], assignment: Assignment<'_>, expected| {
            let args = ["hive", "--json", "issue", "list"]
                .into_iter()
                .chain(args.iter().copied())
                .map(OsString::from)
                .collect();
            let call = Call {
                execution,
                assignment_generation: assignment.generation,
                operation: Operation::List,
            };
            let status = invoke(args, &call, Ok(Some(&assignment)), 10);
            println!("case page or saved selection: {status:?}");
            assert_eq!(status, ExitCode::from(expected));
        };
        let page = [
            "--workspace-id",
            &workspace,
            "--database",
            "db",
            "--port",
            &port,
            "--all",
            "--limit",
            "1",
            "--cursor",
            &cursor,
        ];
        run(&page, assignment, 0);
        run(
            &page,
            Assignment {
                generation: 2,
                ..assignment
            },
            5,
        );
        run(&["--work-root", "."], assignment, 6);
    }
}

#[cfg(target_os = "linux")]
mod write_fixture;
