//! Which of the assistant's chats a CLI session belongs to, from the files of its channels service: the part of
//! `jarvis-sessions.mjs` that `/api/mac` needs (a session id in, a bucket name out).
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Default)]
pub struct Chats {
    /// CLI session id → chat key.
    keys: HashMap<String, String>,
    /// Discord ref → channel name, from the copy of the channel tree.
    channels: HashMap<String, String>,
    crons: HashMap<String, String>,
    labels: Value,
    other: String,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("regex"))
}

fn read_json(p: &Path) -> Value {
    std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

/// (kind, reference) of a chat key.
fn describe(key: &str) -> (&'static str, String) {
    static DISCORD: OnceLock<Regex> = OnceLock::new();
    static GROUP: OnceLock<Regex> = OnceLock::new();
    static TEST: OnceLock<Regex> = OnceLock::new();
    static OLD_GROUP: OnceLock<Regex> = OnceLock::new();
    static OLD_CHANNEL: OnceLock<Regex> = OnceLock::new();
    static CRON: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = re(&DISCORD, r"^discord:(?:[a-z]+:)?(\d+):(\d*)$").captures(key) {
        return ("discord", if c[2].is_empty() { c[1].to_string() } else { c[2].to_string() });
    }
    if let Some(c) = re(&GROUP, r"^whatsapp:([^:]+@g\.us)(?::|$)").captures(key) {
        return ("wa-group", c[1].to_string());
    }
    if key.starts_with("whatsapp:") || key.contains(":whatsapp:direct:") {
        return ("wa-direct", String::new());
    }
    if re(&TEST, r"^(prova|collaudo)[:-]").is_match(key) {
        return ("test", String::new());
    }
    if key.ends_with(":heartbeat") {
        return ("heartbeat", String::new());
    }
    if let Some(c) = re(&OLD_GROUP, r":whatsapp:group:([^:]+)").captures(key) {
        return ("wa-group", c[1].to_string());
    }
    if let Some(c) = re(&OLD_CHANNEL, r":discord:channel:([^:]+)").captures(key) {
        return ("discord", c[1].to_string());
    }
    if key.contains(":discord:direct:") {
        return ("discord", "direct".into());
    }
    if let Some(c) = re(&CRON, r":cron:([0-9a-f-]{36})").captures(key) {
        return ("cron", c[1].to_string());
    }
    if key.contains(":subagent:") {
        return ("sub", String::new());
    }
    ("other", String::new())
}

fn looks_like_id(s: &str) -> bool {
    static ID: OnceLock<Regex> = OnceLock::new();
    re(&ID, r"(?i)@g\.us|@s\.whatsapp|@lid\b|^whatsapp:g-|^discord:g-|^\+?\d{6,}$|[0-9a-f]{8}-[0-9a-f]{4}-").is_match(s)
}

fn readable(v: Option<&str>, reference: &str, prefix: &str) -> String {
    match v.filter(|v| !v.is_empty() && !looks_like_id(v)) {
        Some(v) => v.to_string(),
        None => {
            let from = if reference.is_empty() { v.unwrap_or("") } else { reference };
            let chars: Vec<char> = from.chars().filter(char::is_ascii_alphanumeric).collect();
            format!("{prefix}-{}", chars[chars.len().saturating_sub(4)..].iter().collect::<String>())
        }
    }
}

impl Chats {
    /// `config` is the `jarvis` object of the hub's config; `tree` the copy of the Discord channel tree.
    pub fn read(home: &Path, config: &Value, tree: &Path) -> Chats {
        let channels_home = config["channelsHome"].as_str().map_or_else(|| home.join("Library/Application Support/jarvis-channels"), PathBuf::from);
        let file = |key: &str, name: &str| config[key].as_str().map_or_else(|| channels_home.join(name), PathBuf::from);
        let keys = read_json(&file("sessions", "sessions.json")).as_object().map(|o| o.iter().filter_map(|(k, id)| Some((id.as_str()?.to_string(), k.clone()))).collect()).unwrap_or_default();
        let crons = read_json(&file("jobs", "jobs.json")).as_array().map(|a| a.iter().filter_map(|j| Some((j["id"].as_str()?.to_string(), j["name"].as_str()?.to_string()))).collect()).unwrap_or_default();
        let channels = read_json(tree)["channels"].as_object().map(|o| o.iter().filter_map(|(id, c)| Some((id.clone(), format!("#{}", c["name"].as_str().filter(|n| !n.is_empty())?)))).collect()).unwrap_or_default();
        Chats { keys, channels, crons, labels: config["labels"].clone(), other: config["other"].as_str().unwrap_or("jarvis/altro").to_string() }
    }

    /// The bucket of a session (`bucketName`).
    pub fn bucket(&self, session: Option<&str>) -> String {
        let (kind, reference) = session.and_then(|s| self.keys.get(s)).map_or(("other", String::new()), |k| describe(k));
        let label = |r: &str| self.labels[r].as_str();
        let subject = (kind == "discord").then(|| self.channels.get(&reference)).flatten().map(String::as_str);
        match kind {
            "heartbeat" => "jarvis/heartbeat".into(),
            "wa-direct" => format!("jarvis/{}", label("wa-direct").unwrap_or("whatsapp-diretta")),
            "wa-group" => format!("jarvis/wa:{}", readable(label(&reference), &reference, "gruppo")),
            "discord" => format!("jarvis/discord:{}", readable(label(&reference).or(subject), &reference, "canale")),
            "cron" => {
                let name = self.crons.get(&reference).map(String::as_str).filter(|n| !n.is_empty());
                if name.is_some_and(|n| n.starts_with("heartbeat")) {
                    "jarvis/heartbeat".into()
                } else {
                    format!("jarvis/cron:{}", label(&reference).or(name).unwrap_or("automazione senza nome"))
                }
            }
            "sub" => "jarvis/sub:senza-etichetta".into(),
            "test" => "jarvis/test-e-prove".into(),
            _ => self.other.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_session_id_becomes_its_chat() {
        let dir = std::env::temp_dir().join(format!("hub-chats-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("sessions.json"), r#"{"discord:1:222222222222222222":"a","whatsapp:123456789@s.whatsapp.net:":"b","agent:x:cron:00000000-0000-0000-0000-000000000001":"c","discord:999999999999994321:":"d","agent:x:subagent:1":"e"}"#).unwrap();
        std::fs::write(dir.join("jobs.json"), r#"[{"id":"00000000-0000-0000-0000-000000000001","name":"Night round"}]"#).unwrap();
        std::fs::write(dir.join("tree.json"), r#"{"channels":{"222222222222222222":{"name":"general"}}}"#).unwrap();
        let c = Chats::read(&dir, &json!({ "channelsHome": dir.to_string_lossy() }), &dir.join("tree.json"));
        let got: Vec<String> = ["a", "b", "c", "d", "e"].iter().map(|s| c.bucket(Some(s))).collect();
        assert_eq!(got, ["jarvis/discord:#general", "jarvis/whatsapp-diretta", "jarvis/cron:Night round", "jarvis/discord:canale-4321", "jarvis/sub:senza-etichetta"]);
        assert_eq!(c.bucket(None), "jarvis/altro");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
