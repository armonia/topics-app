//! The configured endpoints: `validateDirectEndpoint` of
//! `shared/direct-endpoints.ts`, with the sentences Settings shows, and the
//! state file of `services/direct-endpoint-store.ts`.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use topics_server_agents_around::ports::{AtomicWrite, EndpointValidation};
use topics_server_agents_around::services::direct_endpoint_store::DirectEndpointStore;
use unicode_normalization::UnicodeNormalization;

use crate::openai::compatible_config::DirectEndpointConfig;
use crate::openai::ports::EndpointStore;

const MAX_LABEL: usize = 60;

/// `String.prototype.trim`.
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub fn slugify(label: &str) -> String {
    let folded: String = label.to_lowercase().nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    let mut out = String::new();
    let mut gap = false;
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('-');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out.truncate(40);
    out
}

fn base_url(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some_and(|p| !p.is_empty()) {
        return None;
    }
    if url.query().is_some_and(|q| !q.is_empty()) || url.fragment().is_some_and(|f| !f.is_empty()) {
        return None;
    }
    Some(format!("{}{}", url.origin().ascii_serialization(), url.path().trim_end_matches('/')))
}

fn whole(value: &Value) -> Option<f64> {
    value.as_f64().filter(|f| f.fract() == 0.0)
}

/// The endpoint as it is kept, or why not.
pub fn validate(input: &Value) -> Result<Map<String, Value>, String> {
    let record = input.as_object().ok_or("The endpoint must be an object.")?;
    let text = |key: &str| record.get(key).and_then(Value::as_str).map(trim).unwrap_or("");
    let label = text("label");
    if label.is_empty() {
        return Err("The endpoint needs a name.".into());
    }
    if label.encode_utf16().count() > MAX_LABEL {
        return Err("The name is too long.".into());
    }
    let raw_id = Some(text("id")).filter(|i| !i.is_empty()).unwrap_or(label);
    let id = slugify(raw_id);
    if id.is_empty() {
        return Err("The name must contain a letter or a digit.".into());
    }
    let raw_url = text("baseUrl");
    if raw_url.is_empty() {
        return Err("The endpoint needs a base URL.".into());
    }
    let url = base_url(raw_url).ok_or("The base URL must be a plain http or https address.")?;
    let auth = record.get("auth").cloned().unwrap_or_else(|| "none".into());
    if !matches!(auth.as_str(), Some("none" | "bearer")) {
        return Err("Unknown authentication mode.".into());
    }
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("label".into(), label.into());
    out.insert("baseUrl".into(), url.into());
    out.insert("auth".into(), auth);
    if let Some(filter) = record.get("modelFilter") {
        let all = filter.as_array().ok_or("The model list must be an array.")?;
        let models: Vec<&str> = all.iter().filter_map(Value::as_str).map(trim).filter(|m| !m.is_empty()).collect();
        if models.len() != all.len() {
            return Err("Model ids must be non-empty text.".into());
        }
        if !models.is_empty() {
            out.insert("modelFilter".into(), models.into());
        }
    }
    if let Some(timeout) = record.get("timeoutMs").filter(|v| !v.is_null()) {
        if whole(timeout).is_none_or(|t| !(1_000.0..=600_000.0).contains(&t)) {
            return Err("The timeout must be between 1000 and 600000 milliseconds.".into());
        }
        out.insert("timeoutMs".into(), timeout.clone());
    }
    let windows = match record.get("contextWindows").filter(|v| !v.is_null()) {
        Some(raw) => {
            let bad = "Each context window must be a positive whole number of tokens.";
            let map = raw.as_object().ok_or(bad)?;
            if !map.iter().all(|(model, size)| !trim(model).is_empty() && whole(size).is_some_and(|s| s > 0.0)) {
                return Err(bad.into());
            }
            (!map.is_empty()).then(|| map.clone())
        }
        None => None,
    };
    out.insert("includeUsage".into(), record.get("includeUsage").is_none_or(|v| *v == Value::Bool(true)).into());
    if let Some(windows) = windows {
        out.insert("contextWindows".into(), windows.into());
    }
    Ok(out)
}

/// The record a provider takes, from a validated one.
pub fn config_of(endpoint: &Value) -> Option<DirectEndpointConfig> {
    let text = |key: &str| endpoint[key].as_str().map(str::to_string);
    let mut config = DirectEndpointConfig { id: text("id")?, label: text("label")?, base_url: text("baseUrl")?, ..Default::default() };
    config.auth = serde_json::from_value(endpoint["auth"].clone()).unwrap_or_default();
    config.model_filter = serde_json::from_value(endpoint["modelFilter"].clone()).ok().flatten();
    config.timeout_ms = endpoint["timeoutMs"].as_f64().map(|t| t as u64);
    config.include_usage = endpoint["includeUsage"].as_bool();
    config.context_windows = serde_json::from_value(endpoint["contextWindows"].clone()).ok().flatten();
    Some(config)
}

struct Rules;

impl EndpointValidation for Rules {
    fn validate(&self, input: &Value) -> Option<Value> {
        validate(input).ok().map(Value::Object)
    }
}

struct Atomic;

impl AtomicWrite for Atomic {
    fn write_file_atomic(&self, path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
        use std::io::Write;
        let mut temp = path.as_os_str().to_owned();
        temp.push(format!(".{}.{}.tmp", std::process::id(), crate::core::procs::random_uuid()));
        let temp = PathBuf::from(temp);
        let written = (|| {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(mode);
            }
            let _ = mode;
            options.open(&temp)?.write_all(data)?;
            std::fs::rename(&temp, path)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        written
    }
}

/// The store of `STATE_DIR`.
#[derive(Clone)]
pub struct Endpoints(pub PathBuf);

impl Endpoints {
    pub fn with<T>(&self, run: impl FnOnce(&DirectEndpointStore<'_>) -> T) -> T {
        run(&DirectEndpointStore { root: &self.0, validation: &Rules, writer: &Atomic })
    }
}

impl EndpointStore for Endpoints {
    fn list(&self) -> Vec<DirectEndpointConfig> {
        self.with(|s| s.list()).iter().filter_map(config_of).collect()
    }

    fn secret(&self, id: &str) -> Option<String> {
        self.with(|s| s.read_secret(id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_endpoint_is_normalized_or_refused_with_the_sentence_of_the_form() {
        let kept = validate(&json!({ "label": " Mio Server é! ", "baseUrl": "http://127.0.0.1:8080/v1/" })).unwrap();
        assert_eq!(Value::Object(kept), json!({ "id": "mio-server-e", "label": "Mio Server é!", "baseUrl": "http://127.0.0.1:8080/v1", "auth": "none", "includeUsage": true }));
        assert_eq!(validate(&json!({})).unwrap_err(), "The endpoint needs a name.");
        assert_eq!(validate(&json!({ "label": "a", "baseUrl": "http://u:p@h/" })).unwrap_err(), "The base URL must be a plain http or https address.");
    }
}
