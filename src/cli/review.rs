//! Three exclusive ways to invoke a reviewable writer.

use std::path::PathBuf;

use clap::{Args, ValueEnum};

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
pub(crate) enum Decision {
    Allow,
    Deny,
    Withdrawn,
}

#[derive(Args, Default)]
pub(crate) struct WriteReview {
    /// Existing workflow evidence file.
    #[arg(long, required_unless_present_any = ["preview", "decision"], conflicts_with_all = ["preview", "inline_decision"])]
    pub(crate) evidence_file: Option<PathBuf>,
    /// Inspect this exact request without granting, writing or recovering.
    #[arg(long, conflicts_with = "inline_decision")]
    pub(crate) preview: bool,
    #[command(flatten)]
    pub(crate) inline: InlineDecision,
}

impl WriteReview {
    pub(super) fn permits_agent(&self) -> bool {
        self.inline.decision.is_none()
    }
}

#[derive(Args, Default)]
#[group(id = "inline_decision", multiple = true)]
pub(crate) struct InlineDecision {
    /// Operator or trusted host only. Allow executes the reviewed request.
    #[arg(long, value_enum, requires = "review_id")]
    pub(crate) decision: Option<Decision>,
    /// Copy review_id from the inspected preview, including on retry.
    #[arg(long, requires = "decision")]
    pub(crate) review_id: Option<String>,
    /// Nonsecret authorization reference for this decision.
    #[arg(long, requires = "decision")]
    pub(crate) authorization: Option<String>,
    #[arg(long, requires = "decision")]
    pub(crate) evidence_id: Option<String>,
    #[arg(long, requires = "decision")]
    pub(crate) evidence_revision: Option<String>,
    #[arg(long, requires = "decision")]
    pub(crate) source_ref: Option<String>,
    #[arg(long, requires = "decision")]
    pub(crate) issuer_ref: Option<String>,
    /// Inclusive RFC 3339 start of validity.
    #[arg(long, requires = "decision")]
    pub(crate) valid_from: Option<String>,
    /// Exclusive RFC 3339 end of validity.
    #[arg(long, requires = "decision")]
    pub(crate) expires_at: Option<String>,
}

// A few lifecycle commands share transition fields but have additional
// authority requirements outside the inline review workflow.
pub(super) fn file_only(command: clap::Command) -> clap::Command {
    let review = command
        .get_groups()
        .find(|group| Some(group.get_id()) == InlineDecision::group_id().as_ref())
        .expect("transition includes write review")
        .get_args()
        .cloned()
        .collect::<Vec<_>>();
    command.mut_args(|arg| {
        if arg.get_id() == "evidence_file" {
            arg.required(true)
                .required_unless_present(clap::builder::Resettable::Reset)
        } else if review.contains(arg.get_id())
            || matches!(
                arg.get_id().as_str(),
                "preview" | "stop_source_ref" | "stopped_at"
            )
        {
            arg.hide(true)
        } else {
            arg
        }
    })
}

#[cfg(test)]
mod tests {
    use crate::cli::{Format, ParseFailure, parse_args};

    #[test]
    fn only_trial_transitions_offer_inline_review() {
        for (action, supported) in [
            ("select", true),
            ("claim", true),
            ("release", true),
            ("submit", true),
            ("accept", true),
            ("recover", false),
            ("request-changes", false),
            ("submit-epic", false),
            ("cancel", false),
            ("reopen", false),
        ] {
            let args = ["hive", "issue", action, "--help"];
            let Err(ParseFailure::Display(help)) = parse_args(args.map(Into::into).into()) else {
                panic!("expected help for {action}");
            };
            let text = help.to_string();
            assert_eq!(text.contains("--preview"), supported, "{action}");
            assert_eq!(text.contains("--decision"), supported, "{action}");
            assert_eq!(text.contains("--review-id"), supported, "{action}");
            assert!(text.contains("--evidence-file"));
        }
    }

    #[test]
    fn file_only_transitions_require_legacy_evidence_during_parse() {
        for (action, fields) in [
            ("cancel", "--reason reason"),
            ("reopen", "--reason reason"),
            (
                "recover",
                "--reason reason --holder h --claim c --stop-evidence s",
            ),
            ("submit-epic", "--file f --evidence e"),
            (
                "request-changes",
                "--file f --submission s --approval approval",
            ),
        ] {
            let parse = |mode| {
                format!("hive issue {action} i --actor a --request-id r --if-match i=v {fields} {mode} --json")
                    .split_whitespace()
                    .map(Into::into)
                    .collect()
            };
            assert!(
                parse_args(parse("--evidence-file file")).is_ok(),
                "{action}"
            );
            for mode in [
                "--preview",
                "--decision allow --review-id id",
                "--evidence-file file --review-id id",
            ] {
                assert!(
                    matches!(
                        parse_args(parse(mode)),
                        Err(ParseFailure::Invalid {
                            format: Format::Json,
                            ..
                        })
                    ),
                    "{action} {mode}"
                );
            }
        }
    }
}
