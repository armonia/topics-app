//! `shared/created-by.ts`: who opened a card (`tasks.created_by`).

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::shared::types::{js_trim, wire_enum};

pub const CREATED_BY_HUMAN: &str = "human";
/// What a board-API caller that names nobody gets.
pub const API_CALLER_CREATED_BY: &str = "agent:api";
/// How long an agent's card may sit in backlog before the coordinator is told.
pub const UNOWNED_BACKLOG_MS: i64 = 10 * 60 * 1000;

static CREATED_BY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A(?:human|(?:agent|cron):[A-Za-z0-9][A-Za-z0-9._-]{0,63})\z").expect("a constant pattern"));

/// The value when it is well formed.
pub fn parse_created_by(value: &Value) -> Option<String> {
    value.as_str().map(js_trim).filter(|v| CREATED_BY_RE.is_match(v)).map(str::to_string)
}

wire_enum! {
    CreatedByKind {
        Human = "human",
        Agent = "agent",
        Cron = "cron",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CreatedByParts {
    pub kind: CreatedByKind,
    pub name: Option<String>,
}

pub fn split_created_by(value: Option<&str>) -> Option<CreatedByParts> {
    let v = parse_created_by(&Value::from(value?))?;
    if v == CREATED_BY_HUMAN {
        return Some(CreatedByParts { kind: CreatedByKind::Human, name: None });
    }
    let (kind, name) = v.split_once(':')?;
    Some(CreatedByParts { kind: CreatedByKind::parse(kind)?, name: Some(name.to_string()) })
}
