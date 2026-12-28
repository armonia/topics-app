//! `server/lib/provider-hold-broadcast.ts`: the frame the windows read.

use serde_json::{json, Value};

/// `hold` is the provider hold as its owner serialises it, or `None`. An API
/// outage goes out as no hold.
pub fn provider_hold_frame(hold: Option<&Value>) -> Value {
    match hold {
        Some(hold) if hold["window"] != "api-down" => {
            let mut frame = json!({ "type": "provider:hold" });
            for key in ["untilMs", "window", "reason", "sinceMs"] {
                if let Some(v) = hold.get(key) {
                    frame[key] = v.clone();
                }
            }
            frame
        }
        _ => json!({ "type": "provider:hold", "untilMs": null, "window": null, "reason": null, "sinceMs": null }),
    }
}

/// One change of the hold: it goes to the windows, and a lift nudges the sweep.
pub fn on_hold_change(hold: Option<&Value>, broadcast: &dyn Fn(Value), nudge: &dyn Fn()) {
    broadcast(provider_hold_frame(hold));
    if hold.is_none() {
        nudge();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_of_the_hold_is_told_and_a_lift_wakes_the_sweep() {
        let told = std::cell::RefCell::new(Vec::new());
        let nudged = std::cell::Cell::new(0);
        let change = |hold: Option<&Value>| on_hold_change(hold, &|frame| told.borrow_mut().push(frame), &|| nudged.set(nudged.get() + 1));
        change(Some(&json!({ "untilMs": 5, "window": "five_hour", "secret": 1 })));
        change(None);
        assert_eq!(told.borrow()[0], json!({ "type": "provider:hold", "untilMs": 5, "window": "five_hour" }));
        assert_eq!((told.borrow()[1]["untilMs"].clone(), nudged.get()), (Value::Null, 1));
    }
}
