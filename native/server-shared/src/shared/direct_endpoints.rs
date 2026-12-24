//! `shared/direct-endpoints.ts`: configurable OpenAI-compatible endpoints, the
//! shape and the rules that say whether one is usable.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};
use unicode_normalization::UnicodeNormalization;

use crate::shared::types::{js_len, js_trim, wire_enum};

wire_enum! {
    DirectEndpointAuth {
        None = "none",
        Bearer = "bearer",
    }
}

/// The optional fields are absent when the value has nothing to say. Numbers
/// are `Value` numbers so they are written as they came.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectEndpointConfig {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub auth: DirectEndpointAuth,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_filter: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_usage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_windows: Option<Map<String, Value>>,
}

/// What a client may see: the config, plus whether a token exists.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DirectEndpointView {
    #[serde(flatten)]
    pub config: DirectEndpointConfig,
    #[serde(rename = "hasToken")]
    pub has_token: bool,
}

/// What a client may send.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectEndpointInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub label: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<DirectEndpointAuth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_filter: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_usage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_windows: Option<Map<String, Value>>,
}

pub const DIRECT_PROVIDER_PREFIX: &str = "direct-";
const MAX_LABEL_LENGTH: usize = 60;
const MIN_TIMEOUT_MS: u32 = 1_000;
const MAX_TIMEOUT_MS: u32 = 600_000;

/// Slug of a label: lowercase, `[a-z0-9-]` and nothing else.
pub fn slugify_endpoint_label(label: &str) -> String {
    let mut slug = String::new();
    let mut gap = false;
    for c in label.to_lowercase().nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !slug.is_empty() {
                slug.push('-');
            }
            gap = false;
            slug.push(c);
        } else {
            gap = true;
        }
    }
    slug.truncate(40);
    slug
}

pub fn provider_name_for_endpoint(id: &str) -> String {
    format!("{DIRECT_PROVIDER_PREFIX}{id}")
}

pub fn is_direct_provider_name(name: &str) -> bool {
    name.starts_with(DIRECT_PROVIDER_PREFIX)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ValidationResult {
    Ok { ok: bool, value: Box<DirectEndpointConfig> },
    Refused { ok: bool, error: String },
}

fn normalize_base_url(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let set = |v: Option<&str>| v.is_some_and(|v| !v.is_empty());
    if !parsed.username().is_empty() || set(parsed.password()) || set(parsed.query()) || set(parsed.fragment()) {
        return None;
    }
    Some(format!("{}{}", parsed.origin().ascii_serialization(), parsed.path().trim_end_matches('/')))
}

/// `Number.isInteger(v)`.
fn integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.fract() == 0.0)
}

fn number_of(n: f64) -> Number {
    if n.abs() < 9e15 {
        Number::from(n as i64)
    } else {
        Number::from_f64(n).unwrap_or_else(|| Number::from(0))
    }
}

/// `Err` is a value Bun refuses; `Ok(None)` is an empty record.
fn normalize_context_windows(raw: &Value) -> Result<Option<Map<String, Value>>, ()> {
    // `Object.entries` puts the integer-like keys first: only the first bad
    // entry would matter, and every bad entry answers the same.
    let record = raw.as_object().ok_or(())?;
    let mut out = Map::new();
    for (model, window) in record {
        let window = integer(window).filter(|n| *n > 0.0).ok_or(())?;
        if js_trim(model).is_empty() {
            return Err(());
        }
        // Assigning a number to `out["__proto__"]` creates no key in Bun.
        if model != "__proto__" {
            out.insert(model.clone(), Value::Number(number_of(window)));
        }
    }
    Ok((!out.is_empty()).then_some(out))
}

fn validated(input: &Value) -> Result<DirectEndpointConfig, String> {
    let record = input.as_object().ok_or("The endpoint must be an object.")?;
    let text = |key: &str| record.get(key).and_then(Value::as_str).map_or("", js_trim);

    let label = text("label");
    if label.is_empty() {
        return Err("The endpoint needs a name.".into());
    }
    if js_len(label) > MAX_LABEL_LENGTH {
        return Err("The name is too long.".into());
    }
    let raw_id = Some(text("id")).filter(|v| !v.is_empty()).unwrap_or(label);
    let id = slugify_endpoint_label(raw_id);
    if id.is_empty() {
        return Err("The name must contain a letter or a digit.".into());
    }
    let raw_url = text("baseUrl");
    if raw_url.is_empty() {
        return Err("The endpoint needs a base URL.".into());
    }
    let base_url = normalize_base_url(raw_url).ok_or("The base URL must be a plain http or https address.")?;

    let auth = match record.get("auth") {
        None => DirectEndpointAuth::None,
        Some(v) => v.as_str().and_then(DirectEndpointAuth::parse).ok_or("Unknown authentication mode.")?,
    };

    let mut model_filter = None;
    if let Some(list) = record.get("modelFilter") {
        let list = list.as_array().ok_or("The model list must be an array.")?;
        let models: Vec<String> =
            list.iter().filter_map(Value::as_str).map(js_trim).filter(|m| !m.is_empty()).map(str::to_string).collect();
        if models.len() != list.len() {
            return Err("Model ids must be non-empty text.".into());
        }
        model_filter = Some(models).filter(|m| !m.is_empty());
    }

    let mut timeout_ms = None;
    if let Some(value) = record.get("timeoutMs").filter(|v| !v.is_null()) {
        let value = integer(value)
            .filter(|n| (f64::from(MIN_TIMEOUT_MS)..=f64::from(MAX_TIMEOUT_MS)).contains(n))
            .ok_or_else(|| format!("The timeout must be between {MIN_TIMEOUT_MS} and {MAX_TIMEOUT_MS} milliseconds."))?;
        timeout_ms = Some(number_of(value));
    }

    let mut context_windows = None;
    if let Some(value) = record.get("contextWindows").filter(|v| !v.is_null()) {
        context_windows = normalize_context_windows(value).map_err(|()| "Each context window must be a positive whole number of tokens.")?;
    }

    let include_usage = record.get("includeUsage").is_none_or(|v| *v == Value::Bool(true));

    Ok(DirectEndpointConfig {
        id,
        label: label.to_string(),
        base_url,
        auth,
        model_filter,
        timeout_ms,
        include_usage: Some(include_usage),
        context_windows,
    })
}

/// Validate anything that claims to be an endpoint. The id comes from the label
/// when absent.
pub fn validate_direct_endpoint(input: &Value) -> ValidationResult {
    match validated(input) {
        Ok(value) => ValidationResult::Ok { ok: true, value: Box::new(value) },
        Err(error) => ValidationResult::Refused { ok: false, error },
    }
}
