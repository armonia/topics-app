//! What a turn says of its context after each call (`server/usage/usage-update.ts`).

use std::collections::BTreeMap;

use serde_json::{json, Value};
use topics_server_metering::money::context::{build_context_update, DeclaredWindows};

use crate::wire::metering::money::host::MeteringContext;

/// The `stream:context` payload, whole: the windows take only the standard form,
/// and a frame that misses a field is dropped without a word.
pub(super) fn context_update(declared: BTreeMap<String, f64>, tokens: f64, model: Option<&str>, fallback: Option<&str>, window: Option<f64>) -> Value {
    let own = declared.into_iter().map(|(model, tokens)| (model, json!(tokens))).collect();
    let mut windows = DeclaredWindows::default();
    windows.publish("own", Some(&own));
    build_context_update(&MeteringContext, &windows, tokens, model, fallback, window, &Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `streamContextSchema` of `shared/ws-outbound.ts`: the fields it demands.
    #[test]
    fn the_context_of_a_call_has_every_field_a_window_demands() {
        let update = context_update([("own-model".to_string(), 400_000.0)].into(), 100_000.0, Some("own-model"), None, None);
        let number = |v: &Value| v.as_f64().unwrap();
        assert_eq!(update["usage"]["sessionUpdate"], json!("usage_update"));
        assert_eq!((number(&update["usage"]["used"]), number(&update["usage"]["size"]), number(&update["percent"])), (100_000.0, 400_000.0, 25.0));
        assert_eq!((&update["estimated"], &update["model"]), (&json!(false), &json!("own-model")));
        assert!(["ok", "warn", "critical"].contains(&update["level"].as_str().unwrap()));
        let unknown = context_update(Default::default(), 10.0, Some("never-heard-of"), None, None);
        assert_eq!(unknown["estimated"], json!(true));
    }
}
