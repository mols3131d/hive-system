//! The last verified owner is a local trust anchor. Replay only signed,
//! single-parent edges after it. A release asset alone never changes the owner.
use serde::{Deserialize, Serialize};

use super::{HiveError, args::Device, bytes, digest, github::Github, package, unverified};
use crate::dolt::is_uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pair {
    pub workspace_id: String,
    pub github: Github,
    pub source_key: String,
    pub receiver_key: String,
    pub seed: String,
}

impl Pair {
    pub fn key(&self, device: Device) -> &str {
        match device {
            Device::Source => &self.source_key,
            Device::Receiver => &self.receiver_key,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Anchor {
    pub owner: Device,
    pub generation: u64,
    pub tip: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Attempt {
    pub id: String,
    pub generation: u64,
    pub stop_sha256: String,
    pub conversations: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Offer {
    pub attempt: Attempt,
    pub manifest_sha256: String,
    pub asset_id: u64,
    pub ciphertext_sha256: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Published {
    pub offer: Offer,
    pub oid: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Decision {
    Offer(Offer),
    Abort(Attempt),
    Accept(String),
    Cancel(String),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signed {
    decision: Decision,
    signature: String,
}

pub(super) enum Outcome {
    Aborted(Attempt),
    Cancelled(Published),
    Accepted(Published),
}

pub(super) struct Chain {
    pub anchor: Anchor,
    pub pending: Option<Published>,
    pub outcome: Option<Outcome>,
}

impl Chain {
    pub fn read(pair: &Pair, anchor: &Anchor) -> Result<Self, HiveError> {
        let mut chain = Self::new(anchor.clone());
        for commit in pair.github.chain(&anchor.tip)? {
            let signed: Signed = serde_json::from_slice(&commit.body).map_err(|_| unverified())?;
            let key = pair.key(chain.signer(&signed.decision));
            if commit.parent != chain.tip() {
                return Err(unverified());
            }
            package::verify(
                &chain.message(pair, &signed.decision)?,
                &signed.signature,
                key,
            )?;
            chain.apply(signed.decision, commit.oid)?;
        }
        Ok(chain)
    }

    pub fn new(anchor: Anchor) -> Self {
        Self {
            anchor,
            pending: None,
            outcome: None,
        }
    }

    pub fn tip(&self) -> &str {
        self.pending.as_ref().map_or(&self.anchor.tip, |p| &p.oid)
    }

    fn signer(&self, decision: &Decision) -> Device {
        if matches!(decision, Decision::Accept(_)) {
            self.anchor.owner.peer()
        } else {
            self.anchor.owner
        }
    }

    fn message(&self, pair: &Pair, decision: &Decision) -> Result<Vec<u8>, HiveError> {
        // Include private enrollment, exact parent, prior owner and all offer
        // metadata in the signature without writing private fields to Git.
        bytes(&(
            "hive-control-v1",
            pair,
            &self.anchor,
            &self.pending,
            decision,
        ))
    }

    pub fn send(&self, pair: &Pair, local: Device, decision: Decision) -> Result<(), HiveError> {
        if self.signer(&decision) != local {
            return Err(unverified());
        }
        let signature = package::sign(&self.message(pair, &decision)?, pair.key(local))?;
        let body = bytes(&Signed {
            decision,
            signature,
        })?;
        pair.github.publish(self.tip(), &body)?;
        Ok(())
    }

    fn apply(&mut self, decision: Decision, oid: String) -> Result<(), HiveError> {
        let generation = self
            .anchor
            .generation
            .checked_add(1)
            .ok_or_else(unverified)?;
        let valid = |tx: &Attempt| {
            tx.generation == generation && is_uuid(&tx.id) && is_digest(&tx.stop_sha256)
        };
        let outcome = match (self.pending.take(), decision) {
            (None, Decision::Offer(offer))
                if valid(&offer.attempt)
                    && is_digest(&offer.manifest_sha256)
                    && is_digest(&offer.ciphertext_sha256)
                    && offer.asset_id != 0 =>
            {
                self.pending = Some(Published { offer, oid });
                return Ok(());
            }
            (None, Decision::Abort(tx)) if valid(&tx) => Outcome::Aborted(tx),
            (Some(p), Decision::Cancel(id)) if p.offer.attempt.id == id => Outcome::Cancelled(p),
            (Some(p), Decision::Accept(id)) if p.offer.attempt.id == id => {
                self.anchor.owner = self.anchor.owner.peer();
                Outcome::Accepted(p)
            }
            _ => return Err(unverified()),
        };
        self.outcome = Some(outcome);
        self.anchor.generation = generation;
        self.anchor.tip = oid;
        Ok(())
    }
}

fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase())
}

pub(super) fn context(
    pair: &Pair,
    anchor: &Anchor,
    tx: &Attempt,
    manifest: &str,
) -> Result<Vec<u8>, HiveError> {
    bytes(&(
        "hive-backup-v1",
        digest(&bytes(pair)?),
        anchor,
        tx,
        manifest,
    ))
}
