//! `shared/modelMaker.ts`: the company that makes a model, read from its id.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::shared::provider_labels::capitalize;
use crate::shared::types::js_trim;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModelMakerInfo {
    /// A company id, `vendor:<v>`, or `provider:<name>`.
    pub id: String,
    pub label: String,
}

/// The three fixed columns, in this order.
pub const FIXED_MAKERS: [&str; 3] = ["anthropic", "openai", "google"];

pub const MAKER_LABELS: &[(&str, &str)] = &[
    ("anthropic", "Anthropic"), ("openai", "OpenAI"), ("google", "Google"), ("meta", "Meta"), ("mistral", "Mistral"),
    ("qwen", "Qwen"), ("deepseek", "DeepSeek"), ("nvidia", "NVIDIA"), ("zai", "Z.ai"), ("moonshot", "Moonshot"),
    ("ibm", "IBM"), ("microsoft", "Microsoft"), ("xai", "xAI"), ("cohere", "Cohere"), ("writer", "Writer"),
    ("01ai", "01.AI"), ("ai21", "AI21 Labs"), ("aisingapore", "AI Singapore"), ("bigcode", "BigCode"),
];

/// `vendor/` prefixes and the company they name.
const VENDORS: &[(&str, &str)] = &[
    ("anthropic", "anthropic"), ("openai", "openai"), ("google", "google"), ("meta", "meta"), ("meta-llama", "meta"),
    ("mistralai", "mistral"), ("nv-mistralai", "mistral"), ("deepseek-ai", "deepseek"), ("deepseek", "deepseek"),
    ("moonshotai", "moonshot"), ("z-ai", "zai"), ("zai", "zai"), ("thudm", "zai"), ("x-ai", "xai"), ("01-ai", "01ai"),
    ("ai21labs", "ai21"), ("aisingapore", "aisingapore"), ("bigcode", "bigcode"), ("qwen", "qwen"), ("nvidia", "nvidia"),
    ("ibm", "ibm"), ("microsoft", "microsoft"), ("writer", "writer"), ("cohere", "cohere"),
];

/// Model families on the bare id, first match wins.
static FAMILY_PREFIXES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        ("^claude-", "anthropic"),
        ("^(gpt-|o[0-9]|codex)", "openai"),
        ("^(gemini|gemma|codegemma|recurrentgemma|diffusiongemma)", "google"),
        ("^(llama|codellama)", "meta"),
        ("^(mistral|mixtral|codestral|devstral|magistral|ministral)", "mistral"),
        ("^(qwen|qwq)", "qwen"),
        ("^deepseek", "deepseek"),
        ("^(nemotron|nvidia$)", "nvidia"),
        ("^(glm|zai-)", "zai"),
        ("^kimi", "moonshot"),
        ("^granite", "ibm"),
        ("^phi", "microsoft"),
        ("^grok", "xai"),
        ("^command", "cohere"),
        ("^palmyra", "writer"),
    ]
    .into_iter()
    .map(|(pattern, maker)| (Regex::new(pattern).expect("a constant pattern"), maker))
    .collect()
});

/// Runtime prefixes of a stored `provider:model` value; only these are peeled.
const RUNTIME_PREFIXES: &[&str] = &["topics", "claude-code", "codex", "jcode", "claude", "openai", "gemini", "muse"];

const ENGINE_MAKERS: &[(&str, &str)] = &[
    ("claude-code", "anthropic"), ("topics", "anthropic"), ("claude", "anthropic"), ("codex", "openai"),
    ("openai", "openai"), ("gemini", "google"), ("muse", "meta"),
];

fn lookup(table: &[(&str, &'static str)], key: &str) -> Option<&'static str> {
    table.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

/// The id without a runtime prefix, lower-case.
pub fn bare_model_id(id: &str) -> String {
    let m = js_trim(id).to_lowercase();
    match m.split_once(':') {
        Some((prefix, rest)) if RUNTIME_PREFIXES.contains(&prefix) => rest.to_string(),
        _ => m,
    }
}

pub fn maker_label(maker: &str) -> String {
    lookup(MAKER_LABELS, maker).map_or_else(|| capitalize(maker.strip_prefix("vendor:").unwrap_or(maker)), str::to_string)
}

/// Runtime prefix off; a `vendor/` prefix wins over the family; else the
/// provider that offers it.
pub fn model_maker(id: &str, offered_by_name: &str, offered_by_label: Option<&str>) -> ModelMakerInfo {
    let m = bare_model_id(id);
    let known = |maker: &str| ModelMakerInfo { id: maker.to_string(), label: maker_label(maker) };
    if let Some((vendor, _)) = m.split_once('/').filter(|(vendor, _)| !vendor.is_empty()) {
        return match lookup(VENDORS, vendor) {
            Some(maker) => known(maker),
            None => ModelMakerInfo { id: format!("vendor:{vendor}"), label: maker_label(vendor) },
        };
    }
    let bare = m.split(':').next().unwrap_or("");
    if let Some((_, maker)) = FAMILY_PREFIXES.iter().find(|(pattern, _)| pattern.is_match(bare)) {
        return known(maker);
    }
    ModelMakerInfo { id: format!("provider:{offered_by_name}"), label: offered_by_label.unwrap_or(offered_by_name).to_string() }
}

/// The company of a provider from the static table.
pub fn engine_maker(name: &str) -> Option<&'static str> {
    lookup(ENGINE_MAKERS, name)
}
