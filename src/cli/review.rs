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
    #[arg(long, required_unless_present_any = ["preview", "decision"], conflicts_with_all = ["preview", "decision"])]
    pub(crate) evidence_file: Option<PathBuf>,
    /// Inspect this exact request without granting, writing or recovering.
    #[arg(long, conflicts_with = "decision")]
    pub(crate) preview: bool,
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
