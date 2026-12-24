//! The default engine and fallback order every board inherits, on the settings
//! route of all boards.

use serde::Serialize;
use serde_json::Value;

use super::num;
use crate::ports::{DispatchDefaultsStore, PortError, FALLBACK_ENGINES};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchDefaults {
    pub dispatch_model: String,
    pub dispatch_fallback_order: Option<Vec<String>>,
}

/// `None` leaves the field as it is; `Some(None)` clears the order.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchDefaultsPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch_fallback_order: Option<Option<Vec<String>>>,
}

pub fn dispatch_default_fields(store: &dyn DispatchDefaultsStore) -> Result<DispatchDefaults, PortError> {
    store.defaults()
}

pub fn has_dispatch_default_patch(body: &Value) -> bool {
    body.get("dispatchModel").is_some_and(Value::is_string)
        || body.get("dispatchFallbackOrder").is_some_and(|order| order.is_array() || order.is_null())
}

/// Writes only what the body carries. "auto", "", null and [] clear a default.
pub fn apply_dispatch_default_patch(store: &dyn DispatchDefaultsStore, body: &Value) -> Result<(), PortError> {
    let known = |engine: &&str| FALLBACK_ENGINES.contains(engine);
    store.update(DispatchDefaultsPatch {
        dispatch_model: body.get("dispatchModel").and_then(Value::as_str).map(|model| num::trim(model).to_string()),
        dispatch_fallback_order: match body.get("dispatchFallbackOrder") {
            Some(Value::Array(order)) => Some(Some(order.iter().filter_map(Value::as_str).filter(known).map(str::to_string).collect())),
            Some(Value::Null) => Some(None),
            _ => None,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Row(RefCell<Vec<DispatchDefaultsPatch>>);

    impl DispatchDefaultsStore for Row {
        fn defaults(&self) -> Result<DispatchDefaults, PortError> {
            Ok(DispatchDefaults { dispatch_model: "auto".into(), dispatch_fallback_order: None })
        }
        fn update(&self, patch: DispatchDefaultsPatch) -> Result<(), PortError> {
            self.0.borrow_mut().push(patch);
            Ok(())
        }
    }

    #[test]
    fn a_body_with_neither_field_is_no_patch() {
        for body in [json!(null), json!({}), json!([]), json!("x"), json!({ "dispatchModel": 3 }), json!({ "dispatchFallbackOrder": "claude" })] {
            assert!(!has_dispatch_default_patch(&body), "{body}");
        }
        for body in [json!({ "dispatchModel": "" }), json!({ "dispatchFallbackOrder": null }), json!({ "dispatchFallbackOrder": [] })] {
            assert!(has_dispatch_default_patch(&body), "{body}");
        }
    }

    #[test]
    fn only_known_engines_and_the_trimmed_model_are_written() {
        let row = Row::default();
        apply_dispatch_default_patch(&row, &json!({ "dispatchModel": " codex:auto\n", "dispatchFallbackOrder": ["jcode", "other", 1, "claude"] })).unwrap();
        apply_dispatch_default_patch(&row, &json!({ "dispatchFallbackOrder": null })).unwrap();
        let written: Vec<Value> = row.0.borrow().iter().map(|p| serde_json::to_value(p).unwrap()).collect();
        assert_eq!(written[0], json!({ "dispatchModel": "codex:auto", "dispatchFallbackOrder": ["jcode", "claude"] }));
        assert_eq!(written[1], json!({ "dispatchFallbackOrder": null }));
        assert_eq!(dispatch_default_fields(&row).unwrap().dispatch_model, "auto");
    }
}
