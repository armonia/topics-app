//! The pure parsers of `machine-security.ts`.

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;
use serde_json::Value;

use super::{js_trim, jsdate, re};
use crate::ports::machine::{Calendar, Versions};

#[derive(Debug, Clone, Serialize)]
pub struct MacInstall {
    pub name: String,
    pub version: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct NamedAt {
    pub name: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct VersionAt {
    pub version: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdate {
    pub id: String,
    pub offered_at: Option<i64>,
}

/// `YYYY-MM-DD HH:MM:SS` in UTC; the two separators are already checked.
fn plist_time(text: &str, calendar: &dyn Calendar) -> Option<i64> {
    jsdate::parse(&format!("{}Z", text.replacen(' ', "T", 1)), calendar)
}

pub fn mac_install_history(text: &str, calendar: &dyn Calendar) -> Vec<MacInstall> {
    let blocks = re!(r"(?m)^\s{2}[0-9]+ => \{$").split(text).skip(1);
    blocks
        .filter_map(|block| {
            let name = re!(r#""displayName" => "(.*)""#).captures(block)?[1].to_string();
            let version = re!(r#""displayVersion" => "(.*)""#).captures(block).map(|c| c[1].to_string()).unwrap_or_default();
            let date = re!(r#""date" => ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}) \+0000"#).captures(block)?;
            let at = plist_time(&date[1], calendar)?;
            (!name.is_empty()).then_some(MacInstall { name, version, at })
        })
        .collect()
}

fn mac_security_name(name: &str) -> bool {
    !re!(r"(?i)(setup|recovery|dependencies)").is_match(name) && re!(r"(?i)^(macOS(?-u:\b)|.*(security|sicurezza)|xprotect|mrt(?-u:\b)|safari|.*rapid)").is_match(name)
}

pub fn last_mac_security_update(history: &[MacInstall]) -> Option<NamedAt> {
    let mut best: Option<&MacInstall> = None;
    for h in history {
        if mac_security_name(&h.name) && best.is_none_or(|b| h.at > b.at) {
            best = Some(h);
        }
    }
    best.map(|h| NamedAt { name: h.name.clone(), at: h.at })
}

pub fn last_xprotect(history: &[MacInstall]) -> Option<VersionAt> {
    let mut best: Option<&MacInstall> = None;
    for h in history {
        if re!(r"(?i)^XProtect").is_match(&h.name) && best.is_none_or(|b| h.at > b.at) {
            best = Some(h);
        }
    }
    best.map(|h| VersionAt { version: h.version.clone(), at: h.at })
}

fn numbers(dotted: &str) -> Vec<u64> {
    dotted.split('.').map(|n| n.parse().unwrap_or(0)).collect()
}

fn minor_version(id: &str) -> Option<Vec<u64>> {
    re!(r"^MSU_UPDATE_.*_patch_([0-9.]+)_minor$").captures(id).map(|c| numbers(&c[1]))
}

pub fn mac_pending_updates(text: &str, installed: Option<&str>, calendar: &dyn Calendar, versions: &dyn Versions) -> Vec<PendingUpdate> {
    let mut offered: HashMap<&str, i64> = HashMap::new();
    let offers = re!(r#""FirstOfferDateDictionary" => \{([\s\S]*?)\n\s{2}\}"#).captures(text).and_then(|c| c.get(1)).map_or("", |m| m.as_str());
    for c in re!(r#""([^"]+)" => ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}) \+0000"#).captures_iter(offers) {
        let (Some(id), Some(date)) = (c.get(1), c.get(2)) else { continue };
        if let Some(at) = plist_time(date.as_str(), calendar) {
            offered.insert(id.as_str(), at);
        }
    }
    let current = installed.map(js_trim).filter(|v| re!(r"^[0-9]+(\.[0-9]+)*$").is_match(v)).map(numbers);
    let recommended = re!(r#""RecommendedUpdates" => \[([\s\S]*?)\n\s{2}\]"#).captures(text).and_then(|c| c.get(1)).map_or("", |m| m.as_str());
    re!(r#""Identifier" => "([^"]+)""#)
        .captures_iter(recommended)
        .filter_map(|c| {
            let id = c.get(1)?.as_str();
            if !re!(r"^MSU_UPDATE_.*_minor$").is_match(id) {
                return None;
            }
            let mut offered_at = offered.get(id).copied();
            if let (Some(current), Some(target)) = (&current, minor_version(id)) {
                for (other, at) in &offered {
                    let Some(v) = minor_version(other) else { continue };
                    if versions.compare(&v, current).is_gt() && versions.compare(&v, &target).is_le() && offered_at.is_none_or(|known| *at < known) {
                        offered_at = Some(*at);
                    }
                }
            }
            Some(PendingUpdate { id: id.to_string(), offered_at })
        })
        .collect()
}

pub fn file_vault(text: &str) -> Option<&'static str> {
    if re!(r"(?i)FileVault is On").is_match(text) {
        Some("on")
    } else if re!(r"(?i)FileVault is Off").is_match(text) {
        Some("off")
    } else if re!(r"(?i)in progress|Encryption in progress|Decryption in progress").is_match(text) {
        Some("working")
    } else {
        None
    }
}

pub fn mac_firewall(text: &str) -> Option<bool> {
    if re!(r"(?i)enabled|State = [12]").is_match(text) {
        Some(true)
    } else if re!(r"(?i)disabled|State = 0").is_match(text) {
        Some(false)
    } else {
        None
    }
}

pub fn sshd_t(text: &str) -> Option<bool> {
    re!(r"(?im)^passwordauthentication\s+(yes|no)(?-u:\b)").captures(text).map(|c| c[1].eq_ignore_ascii_case("yes"))
}

pub fn sshd_config(text: &str) -> bool {
    for raw in text.split('\n') {
        let line = js_trim(raw);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if re!(r"(?i)^match(?-u:\b)").is_match(line) {
            break;
        }
        if let Some(c) = re!(r"(?i)^passwordauthentication\s+(yes|no)(?-u:\b)").captures(line) {
            return c[1].eq_ignore_ascii_case("yes");
        }
    }
    true
}

/// A port written with more digits than any port has is not one.
pub fn netstat_listening(text: &str) -> Vec<u32> {
    let mut ports = BTreeSet::new();
    for line in text.split('\n') {
        if !re!(r"(?-u:\b)LISTEN(?-u:\b)").is_match(line) {
            continue;
        }
        let Some(local) = line.split_whitespace().nth(3) else { continue };
        let Some(c) = re!(r"^(.*)\.([0-9]+)$").captures(local) else { continue };
        if re!(r"^(127\.|::1$)").is_match(&c[1]) {
            continue;
        }
        if let Ok(port) = c[2].parse::<u32>() {
            ports.insert(port);
        }
    }
    ports.into_iter().collect()
}

pub fn key_value_lines(text: &str) -> Vec<(String, String)> {
    text.split('\n')
        .filter_map(|line| {
            let c = re!(r"^([a-z]+)=(.*)$").captures(js_trim(line))?;
            Some((c[1].to_string(), c[2].to_string()))
        })
        .collect()
}

pub fn autopatch_log(text: &str, calendar: &dyn Calendar) -> Option<i64> {
    text.split('\n')
        .filter_map(|line| re!(r"^([0-9]{4}-[0-9]{2}-[0-9]{2}T\S+)\s+aggiornati:").captures(line).and_then(|c| jsdate::parse(&c[1], calendar)))
        .max()
}

pub fn apt_history(text: &str, calendar: &dyn Calendar) -> Option<i64> {
    re!(r"(?m)^End-Date:\s+([0-9]{4}-[0-9]{2}-[0-9]{2})\s+([0-9]{2}:[0-9]{2}:[0-9]{2})")
        .captures_iter(text)
        .filter_map(|c| jsdate::parse(&format!("{}T{}Z", &c[1], &c[2]), calendar))
        .max()
}

pub fn apt_security_pending(text: &str) -> usize {
    text.split('\n').filter(|l| l.contains("[upgradable from:") && re!(r"-security(?-u:\b)").is_match(l)).count()
}

pub const FAILED_LOGIN_PATTERN: &str = "Failed password|Invalid user|authentication failure|Failed publickey";

pub fn failed_logins(text: &str, since_ms: Option<i64>, calendar: &dyn Calendar) -> usize {
    let mut pids = BTreeSet::new();
    let mut loose = 0;
    for line in text.split('\n') {
        if !re!(FAILED_LOGIN_PATTERN).is_match(line) {
            continue;
        }
        if let Some(since) = since_ms {
            let time = re!(r"^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+[+-][0-9]{2}:[0-9]{2})").captures(line).and_then(|c| jsdate::parse(&c[1], calendar));
            if time.is_some_and(|t| t < since) {
                continue;
            }
        }
        match re!(r"sshd(?:-session)?\[([0-9]+)\]").captures(line) {
            Some(c) => {
                pids.insert(c[1].to_string());
            }
            None => loose += 1,
        }
    }
    pids.len() + loose
}

pub fn gocryptfs_mounts(text: &str) -> Vec<String> {
    text.split('\n')
        .filter_map(|line| {
            let cols: Vec<&str> = line.split(' ').collect();
            (cols.len() >= 3 && cols[2].contains("gocryptfs")).then(|| cols[1].to_string())
        })
        .collect()
}

/// `string | true`: the path when it says where.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Declared {
    Path(String),
    Somewhere(bool),
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn declared_private(json: &Value) -> Option<Declared> {
    let entries: Vec<(&str, &Value)> = match json {
        Value::Object(map) => {
            // `Object.entries`: integer-like keys first, ascending.
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut first: Vec<_> = map.iter().filter(|(k, _)| index(k).is_some()).collect();
            first.sort_by_key(|(k, _)| index(k));
            first.into_iter().chain(map.iter().filter(|(k, _)| index(k).is_none())).map(|(k, v)| (k.as_str(), v)).collect()
        }
        Value::Array(items) => items.iter().map(|v| ("", v)).collect(),
        _ => return None,
    };
    for (key, value) in entries {
        if key == "private" {
            return match value {
                Value::String(s) if !s.is_empty() => Some(Declared::Path(s.clone())),
                Value::Object(_) | Value::Array(_) => {
                    let place = ["path", "mountpoint", "dir"].iter().filter_map(|k| value.get(k)).find(|v| !v.is_null());
                    Some(match place.and_then(Value::as_str) {
                        Some(p) if !p.is_empty() => Declared::Path(p.to_string()),
                        _ => Declared::Somewhere(true),
                    })
                }
                other => js_truthy(other).then_some(Declared::Somewhere(true)),
            };
        }
        if let Some(found) = declared_private(value) {
            return Some(found);
        }
    }
    None
}
