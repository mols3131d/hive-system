use super::*;
use std::cell::Cell;

fn exercise(role: ContextRole, availability: FinalAssignment) {
    let args: Vec<String> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let execution = Execution {
        actor: "fixture-actor",
        role,
        execution: "fixture-write-execution",
        workspace: "01900000-0000-7000-8000-000000000001",
        project: "01900000-0000-7000-8000-000000000014",
    };
    let call = Call {
        execution,
        assignment_generation: 1,
        operation: Operation::UpdateBody,
    };
    let source = Rc::new(Cell::new(Ok(Some(Assignment {
        execution,
        generation: 1,
        expires_at: 100,
        revoked: false,
        operations: &[Operation::UpdateBody],
    }))));
    let initial = if matches!(availability, FinalAssignment::Missing) {
        Ok(None)
    } else {
        source.get()
    };
    let checks = Rc::new(Cell::new(0));
    let final_checks = checks.clone();
    let final_check = Rc::new(move || {
        final_checks.set(final_checks.get() + 1);
        let current = source.get().unwrap().unwrap();
        // A synthetic host changes its currently advertised assignment when the
        // writer reaches the final check. The compiled-in fixture owns the change.
        match availability {
            FinalAssignment::Current | FinalAssignment::Missing => {}
            FinalAssignment::Revoked => source.set(Ok(Some(Assignment {
                revoked: true,
                ..current
            }))),
            FinalAssignment::Unavailable => source.set(Err(())),
        }
        let current = source.get().map_err(|()| {
            HiveError::new(
                ErrorCode::CommitUncertain,
                "Final assignment could not be checked.",
            )
        })?;
        verify(&call, Ok(current.as_ref()), 10)
    });
    let status = invoke_with_final(
        args.into_iter().map(OsString::from).collect(),
        &call,
        initial.as_ref().map(|value| value.as_ref()).map_err(|_| ()),
        10,
        Some(final_check),
    );
    println!(
        "bound CLI {status:?}, final assignment checks={}",
        checks.get()
    );
    assert!(scope().is_none());
}

#[derive(Clone, Copy)]
enum FinalAssignment {
    Current,
    Missing,
    Revoked,
    Unavailable,
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn queen() {
    exercise(ContextRole::Queen, FinalAssignment::Current);
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn overlord() {
    exercise(ContextRole::Overlord, FinalAssignment::Current);
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn drone() {
    exercise(ContextRole::Drone, FinalAssignment::Current);
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn revoked() {
    exercise(ContextRole::Queen, FinalAssignment::Revoked);
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn unavailable() {
    exercise(ContextRole::Queen, FinalAssignment::Unavailable);
}

#[test]
#[ignore = "isolated WSL2 Dolt fixture subprocess"]
fn missing() {
    exercise(ContextRole::Queen, FinalAssignment::Missing);
}
