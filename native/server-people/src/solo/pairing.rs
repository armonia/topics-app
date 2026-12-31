//! Pairing requests (`auth.ts`): they live in memory for three minutes, and a
//! restart forgets them on purpose.

use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

pub const CODE_TTL_MS: i64 = 3 * 60 * 1000;
const MAX_PER_IP: usize = 3;
const MAX_TOTAL: usize = 200;
const CODE_ALPHABET: &[u8] = b"ACDEFGHJKMNPQRTUVWXY234679";

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    Pending,
    Approved,
    Denied,
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub id: String,
    pub code: String,
    /// What takes the token away: it goes to the asker only, never in a frame.
    pub claim: String,
    pub name: String,
    /// What it showed when it asked: kept with the device, to say what it is.
    pub user_agent: Option<String>,
    pub ip: Option<String>,
    pub created_at: i64,
    pub state: State,
    pub token: Option<String>,
    pub machine_id: Option<String>,
    pub epoch: Option<i64>,
    pub machine: bool,
}

#[derive(Default)]
pub struct Pairing {
    /// In the order they were asked.
    entries: Mutex<Vec<Entry>>,
    /// Approved request ids and when, kept one code lifetime past the entry.
    approved: Mutex<Vec<(String, i64)>>,
}

/// The frame that takes the approval card away.
pub fn resolved(id: &str, approved: bool) -> Value {
    json!({ "type": "auth:pair-resolved", "requestId": id, "approved": approved })
}

impl Pairing {
    pub fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Drops what is older than three minutes; the frames that say so.
    pub fn sweep(&self, now_ms: i64) -> Vec<Value> {
        self.approved.lock().unwrap_or_else(|p| p.into_inner()).retain(|(_, at)| now_ms - at <= CODE_TTL_MS);
        let mut gone = Vec::new();
        self.entries().retain(|e| {
            let live = now_ms - e.created_at <= CODE_TTL_MS;
            if !live {
                gone.push(resolved(&e.id, false));
            }
            live
        });
        gone
    }

    /// Adds a request. A full queue never refuses: the oldest one of the address
    /// with the most goes, and its id comes back.
    pub fn add(&self, entry: Entry) -> Option<String> {
        let mut entries = self.entries();
        let evicted = victim(&entries, entry.ip.as_deref());
        if let Some(id) = &evicted {
            entries.retain(|e| e.id != *id);
        }
        entries.push(entry);
        evicted
    }

    pub fn remember_approved(&self, id: &str, now_ms: i64) {
        self.approved.lock().unwrap_or_else(|p| p.into_inner()).push((id.to_string(), now_ms));
    }

    pub fn was_approved(&self, id: &str) -> bool {
        self.approved.lock().unwrap_or_else(|p| p.into_inner()).iter().any(|(done, _)| done == id)
    }

    /// Takes the one decision of a request: false when it is gone or already taken.
    pub fn decide(&self, id: &str, state: State) -> bool {
        match self.entries().iter_mut().find(|e| e.id == id && e.state == State::Pending) {
            Some(entry) => {
                entry.state = state;
                true
            }
            None => false,
        }
    }

    /// The decision could not be written: the request waits again.
    pub fn undecide(&self, id: &str) {
        if let Some(entry) = self.entries().iter_mut().find(|e| e.id == id) {
            entry.state = State::Pending;
        }
    }

    /// The token an approved request hands to whoever holds its claim.
    pub fn deliver(&self, id: &str, token: String) {
        if let Some(entry) = self.entries().iter_mut().find(|e| e.id == id) {
            entry.token = Some(token);
        }
    }

    pub fn find(&self, id: &str) -> Option<Entry> {
        self.entries().iter().find(|e| e.id == id).cloned()
    }

    pub fn remove(&self, id: &str) {
        self.entries().retain(|e| e.id != id);
    }
}

/// `valutaQuota` (`pairing-quota.ts`).
fn victim(pending: &[Entry], ip: Option<&str>) -> Option<String> {
    let oldest = |group: &mut dyn Iterator<Item = &Entry>| group.min_by_key(|e| e.created_at).map(|e| e.id.clone());
    if let Some(ip) = ip.filter(|ip| !ip.is_empty()) {
        if pending.iter().filter(|e| e.ip.as_deref() == Some(ip)).count() >= MAX_PER_IP {
            return oldest(&mut pending.iter().filter(|e| e.ip.as_deref() == Some(ip)));
        }
    }
    if pending.len() < MAX_TOTAL {
        return None;
    }
    // Per address in the order each first appeared, as a `Map` keeps them.
    let mut groups: Vec<(Option<&str>, Vec<&Entry>)> = Vec::new();
    for e in pending {
        match groups.iter_mut().find(|g| g.0 == e.ip.as_deref()) {
            Some(group) => group.1.push(e),
            None => groups.push((e.ip.as_deref(), vec![e])),
        }
    }
    let first_asked = |g: &[&Entry]| g.iter().map(|e| e.created_at).min().unwrap_or(0);
    let mut worst: Option<Vec<&Entry>> = None;
    for (_, group) in groups {
        let worse = worst.as_ref().is_none_or(|w| group.len() > w.len() || (group.len() == w.len() && first_asked(&group) < first_asked(w)));
        if worse {
            worst = Some(group);
        }
    }
    oldest(&mut worst?.into_iter())
}

/// Six characters nobody has to type: a label to compare, like `ACD-234`.
pub(crate) fn code(bytes: [u8; 6]) -> String {
    let out: String = bytes.iter().map(|&b| CODE_ALPHABET[usize::from(b) % CODE_ALPHABET.len()] as char).collect();
    format!("{}-{}", &out[..3], &out[3..])
}

/// `provenienzaDi`: where a request came from, in a word.
pub fn origin_of(ip: Option<&str>) -> &'static str {
    let Some(ip) = ip.filter(|ip| !ip.is_empty()) else { return "ignota" };
    let low = super::trim(ip).to_lowercase();
    let a = low.strip_prefix("::ffff:").unwrap_or(&low);
    if a.is_empty() {
        return "ignota";
    }
    if a == "::1" || a == "localhost" || a.starts_with("127.") {
        return "locale";
    }
    let hex4 = |p: &str| a.len() > 4 && a.as_bytes()[..4].iter().all(u8::is_ascii_hexdigit) && a.starts_with(p) && a.as_bytes()[4] == b':';
    let second = |first: &str| a.strip_prefix(first).and_then(|r| r.split_once('.')).and_then(|(n, _)| n.parse::<u16>().ok());
    if a.starts_with("10.")
        || a.starts_with("192.168.")
        || a.starts_with("169.254.")
        || second("172.").is_some_and(|n| (16..=31).contains(&n))
        // The shared block Tailscale hands to the owner's own devices.
        || second("100.").is_some_and(|n| (64..=127).contains(&n))
        || ["fe8", "fe9", "fea", "feb", "fc", "fd"].iter().any(|p| hex4(p))
    {
        return "lan";
    }
    let v4 = a.split('.').count() == 4 && a.split('.').all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()));
    if v4 || a.contains(':') {
        "internet"
    } else {
        "ignota"
    }
}

/// `deviceNameFromUserAgent`: a name a person recognises.
pub fn device_name(ua: Option<&str>) -> &'static str {
    let low = ua.unwrap_or("").to_ascii_lowercase();
    [("iphone", "iPhone"), ("ipad", "iPad"), ("android", "Android"), ("macintosh", "Mac"), ("mac os x", "Mac"), ("windows", "Windows"), ("linux", "Linux")]
        .iter()
        .find(|(needle, _)| low.contains(needle))
        .map_or("Dispositivo sconosciuto", |(_, label)| label)
}

/// `/^Topics\/\S+ \(([^)]*)\)/`: the user agent every server sends its nodes; the host in it.
pub fn server_agent(ua: Option<&str>) -> Option<&str> {
    let rest = ua?.strip_prefix("Topics/")?;
    let (version, after) = rest.split_once(' ')?;
    if version.is_empty() || version.contains(crate::js::is_space) {
        return None;
    }
    after.strip_prefix('(')?.split_once(')').map(|(host, _)| host)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, ip: &str, at: i64) -> Entry {
        Entry { id: id.into(), code: String::new(), claim: String::new(), name: String::new(), user_agent: None, ip: Some(ip.into()), created_at: at, state: State::Pending, token: None, machine_id: None, epoch: None, machine: false }
    }

    #[test]
    fn a_full_queue_evicts_and_never_refuses() {
        let pairing = Pairing::default();
        for i in 0..3 {
            assert_eq!(pairing.add(entry(&format!("a{i}"), "10.0.0.1", i)), None);
        }
        assert_eq!(pairing.add(entry("a3", "10.0.0.1", 3)).as_deref(), Some("a0"));
        for i in 0..197 {
            assert_eq!(pairing.add(entry(&format!("b{i}"), &format!("10.1.0.{i}"), 10 + i)), None);
        }
        assert_eq!(pairing.add(entry("c", "10.9.9.9", 999)).as_deref(), Some("a1"));
        assert_eq!(pairing.entries().len(), 200);
    }

    #[test]
    fn a_request_lives_three_minutes() {
        let pairing = Pairing::default();
        pairing.add(entry("a", "10.0.0.1", 0));
        assert!(pairing.sweep(CODE_TTL_MS).is_empty());
        assert_eq!(pairing.sweep(CODE_TTL_MS + 1), [resolved("a", false)]);
        assert!(pairing.entries().is_empty());
    }

    #[test]
    fn where_and_who_are_told_in_words() {
        let origins = [("127.0.0.1", "locale"), ("::ffff:192.168.1.7", "lan"), ("172.32.0.1", "internet"), ("100.64.0.1", "lan"), ("::ffff:100.127.255.254", "lan"), ("100.63.255.255", "internet"), ("100.128.0.1", "internet"), ("fe80::1", "lan"), ("2001:db8::1", "internet"), ("x", "ignota")];
        for (ip, said) in origins {
            assert_eq!(origin_of(Some(ip)), said, "{ip}");
        }
        assert_eq!(device_name(Some("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)")), "iPhone");
        assert_eq!(server_agent(Some("Topics/2.1.0 (study-pc)")), Some("study-pc"));
        assert_eq!(server_agent(Some("Mozilla/5.0 (x)")), None);
        assert_eq!(code([0, 1, 2, 3, 4, 26]), "ACD-EFA");
    }
}
