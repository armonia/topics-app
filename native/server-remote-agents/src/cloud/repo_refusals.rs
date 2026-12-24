//! The repositories the Claude GitHub app refuses, per account, each with its
//! expiry: a repository is off the cloud only while EVERY account refuses it.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use super::{lock, Clock};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRefusal {
    pub account: Option<String>,
    pub until_ms: i64,
}

/// Every account that may launch refuses the repository: who, until when.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RepoRefusal {
    pub repo: String,
    pub accounts: Vec<AccountRefusal>,
}

pub struct RepoRefusals {
    now: Clock,
    hold_ms: i64,
    until: Mutex<HashMap<(Option<String>, String), i64>>,
}

impl RepoRefusals {
    /// `hold_ms` defaults to 6 hours.
    pub fn new(now: Clock, hold_ms: Option<i64>) -> Self {
        Self { now, hold_ms: hold_ms.unwrap_or(6 * 3_600_000), until: Mutex::default() }
    }

    /// This account was refused this repository just now.
    pub fn refuse(&self, account: Option<&str>, slug: &str) {
        let until = (self.now)().saturating_add(self.hold_ms);
        lock(&self.until).insert((account.map(str::to_owned), slug.to_owned()), until);
    }

    /// The expiry of this account's refusal, or `None` when none is still valid.
    pub fn live(&self, account: Option<&str>, slug: &str) -> Option<i64> {
        let until = *lock(&self.until).get(&(account.map(str::to_owned), slug.to_owned()))?;
        (until > (self.now)()).then_some(until)
    }

    /// The refusals of every account given, or `None` as soon as one can still clone.
    pub fn of_all(&self, accounts: &[Option<String>], slug: &str) -> Option<RepoRefusal> {
        let accounts = accounts
            .iter()
            .map(|a| self.live(a.as_deref(), slug).map(|until_ms| AccountRefusal { account: a.clone(), until_ms }))
            .collect::<Option<Vec<_>>>()?;
        (!accounts.is_empty()).then(|| RepoRefusal { repo: slug.to_owned(), accounts })
    }
}
