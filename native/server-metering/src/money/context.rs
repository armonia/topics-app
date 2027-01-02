//! `scripts/lib/usage/context-window.ts`, `declared-windows.ts` and `usage-update.ts`.

use std::collections::HashMap;

use serde_json::{Map, Value};

use super::js::{self, filled, num, positive_of};
use super::ports::{ContextLevel, ContextTable, ContextWindow};

/// The windows providers declared, by lower-cased model name.
#[derive(Debug, Default)]
pub struct DeclaredWindows {
    declared: HashMap<String, f64>,
    by_provider: HashMap<String, Vec<String>>,
}

impl DeclaredWindows {
    /// Replaces whatever `provider` said before; `None` clears it.
    pub fn publish(&mut self, provider: &str, windows: Option<&Map<String, Value>>) {
        for name in self.by_provider.remove(provider).unwrap_or_default() {
            self.declared.remove(&name);
        }
        let Some(windows) = windows else { return };
        let mut owned = Vec::new();
        for (model, tokens) in windows {
            let Some(tokens) = tokens.as_f64().filter(|t| t.is_finite() && *t > 0.0) else { continue };
            let key = model.to_lowercase();
            self.declared.insert(key.clone(), js::round(tokens));
            owned.push(key);
        }
        if !owned.is_empty() {
            self.by_provider.insert(provider.to_string(), owned);
        }
    }

    pub fn declared_for(&self, model: Option<&str>) -> Option<f64> {
        self.declared.get(&filled(model)?.to_lowercase()).copied()
    }

    pub fn reset(&mut self) {
        self.declared.clear();
        self.by_provider.clear();
    }

    /// The window to budget against: a declaration wins over the table.
    pub fn context_window_for(&self, table: &dyn ContextTable, model: Option<&str>, declared: Option<f64>) -> ContextWindow {
        table.context_window_for(model, declared.or_else(|| self.declared_for(model)))
    }
}

/// The window an already recorded measure is read against.
pub fn window_for_measure(
    table: &dyn ContextTable,
    declared: &DeclaredWindows,
    measure_model: Option<&str>,
    window_tokens: f64,
    estimated: bool,
    used_tokens: f64,
    current_model: Option<&str>,
) -> ContextWindow {
    let covering = |window, model| table.window_covering_measure(window, model, used_tokens);
    if let Some(current_model) = filled(current_model) {
        let current = declared.context_window_for(table, Some(current_model), None);
        if current.known {
            return covering(current, Some(current_model));
        }
    }
    let from_measure = table.context_window_for(measure_model, None);
    if from_measure.known {
        return covering(from_measure, measure_model);
    }
    covering(ContextWindow { tokens: window_tokens, known: !estimated }, current_model.or(measure_model))
}

#[derive(Debug, Clone, PartialEq)]
pub struct ContextUsage {
    pub used: f64,
    pub size: f64,
    pub percent: f64,
    pub level: ContextLevel,
    /// `window` or `cost`; `None` when the level is `ok`.
    pub reason: Option<&'static str>,
    pub estimated: bool,
}

impl ContextUsage {
    pub fn to_value(&self) -> Value {
        let mut out = js::object([
            ("used", num(self.used)),
            ("size", num(self.size)),
            ("percent", num(self.percent)),
            ("level", self.level.as_str().into()),
        ]);
        if let Some(reason) = self.reason {
            out.insert("reason".into(), reason.into());
        }
        out.insert("estimated".into(), self.estimated.into());
        Value::Object(out)
    }
}

pub fn classify_context(table: &dyn ContextTable, used: f64, window: ContextWindow) -> ContextUsage {
    let size = if window.tokens > 0.0 { window.tokens } else { table.default_context_window() };
    let used = if used.is_finite() && used > 0.0 { js::round(used) } else { 0.0 };
    let percent = js::round(used / size * 100.0).min(100.0);
    let by_percent = table.level_from_percent(percent);
    let by_tokens = table.level_from_tokens(used);
    let level = by_percent.max(by_tokens);
    let reason = match level {
        ContextLevel::Ok => None,
        _ if by_percent >= by_tokens => Some("window"),
        _ => Some("cost"),
    };
    ContextUsage { used, size, percent, level, reason, estimated: !window.known }
}

/// The prompt the model just saw: input plus both cache shares, never output.
pub fn context_tokens_from_usage(usage: &Value) -> f64 {
    ["inputTokens", "cacheRead", "cacheCreation"].iter().map(|k| positive_of(&usage[*k])).sum()
}

fn wire(usage: &ContextUsage, model: Option<&str>, cost: &Value) -> Value {
    let mut block = js::object([("sessionUpdate", "usage_update".into()), ("used", num(usage.used)), ("size", num(usage.size))]);
    if js::truthy(cost) {
        block.insert("cost".into(), cost.clone());
    }
    let mut out = js::object([("usage", Value::Object(block)), ("percent", num(usage.percent)), ("level", usage.level.as_str().into())]);
    if let Some(reason) = usage.reason {
        out.insert("reason".into(), reason.into());
    }
    out.insert("estimated".into(), usage.estimated.into());
    if let Some(model) = filled(model) {
        out.insert("model".into(), model.into());
    }
    Value::Object(out)
}

/// The numerator and the model name into the frame sent over WS and REST.
pub fn build_context_update(
    table: &dyn ContextTable,
    declared: &DeclaredWindows,
    tokens: f64,
    model: Option<&str>,
    fallback_model: Option<&str>,
    window_tokens: Option<f64>,
    cost: &Value,
) -> Value {
    let shown = filled(model).or(filled(fallback_model));
    let given = window_tokens.filter(|t| t.is_finite() && *t > 0.0).map(|t| ContextWindow { tokens: js::round(t), known: true });
    let window_model = table.window_model_for(model, fallback_model);
    let window = given.unwrap_or_else(|| declared.context_window_for(table, window_model.as_deref(), None));
    let window = table.window_covering_measure(window, window_model.as_deref(), tokens);
    wire(&classify_context(table, tokens, window), shown, cost)
}

/// The same frame from a measure already classified.
pub fn context_update_from_usage(usage: &ContextUsage, model: Option<&str>, cost: &Value) -> Value {
    wire(usage, model, cost)
}
