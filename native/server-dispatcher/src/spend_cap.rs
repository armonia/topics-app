//! The spend brake, born off: both caps at zero mean unlimited
//! (`task-dispatcher-spend-cap.ts`). It fails open and refuses the next turn,
//! never cuts a running one.

use std::cell::Cell;

use serde::{Deserialize, Serialize};
use topics_server_core::js;

use crate::ports_helpers::{CostParts, Pricing, SpendStore};

/// The two caps as the reserved `*` row carries them. Zero = unlimited.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendCaps {
    pub per_task_cents: f64,
    pub per_day_cents: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendStop {
    pub spent_cents: f64,
    pub cap_cents: f64,
    pub until_ms: Option<i64>,
}

/// Cents to dollars, the way it is written to a person (`toFixed(2)`).
pub fn usd(cents: f64) -> String {
    let dollars = cents / 100.0;
    let text = if dollars.is_nan() {
        "NaN".to_owned()
    } else if dollars.is_infinite() {
        format!("{}Infinity", if dollars < 0.0 { "-" } else { "" })
    } else if dollars.abs() >= 1e21 {
        js::number(dollars)
    } else if dollars == 0.0 {
        "0.00".to_owned()
    } else {
        // `toFixed` takes the larger of two equally near values; an exact tie
        // at two decimals is an odd number of eighths.
        let eighths = dollars * 8.0;
        let tie = eighths.fract() == 0.0 && (eighths % 2.0).abs() == 1.0;
        let value = if tie { dollars + dollars.signum() * 1e-3 } else { dollars };
        format!("{value:.2}")
    };
    format!("{text} USD")
}

/// The per-card cap, cumulative.
pub fn over_task_spend_cap(spent_cents: Option<f64>, per_task_cents: f64) -> bool {
    if per_task_cents <= 0.0 {
        return false;
    }
    let spent = spent_cents.unwrap_or(0.0);
    if !spent.is_finite() || spent <= 0.0 {
        return false; // fail open
    }
    spent >= per_task_cents
}

pub fn task_spend_message(spent_cents: Option<f64>, cap_cents: f64) -> String {
    format!(
        "Tetto di spesa per card raggiunto: {} su un tetto di {}. Il turno successivo non parte. Alza il tetto dalle impostazioni della board, oppure chiudi la card.", // allow-italian: card thread text
        usd(spent_cents.unwrap_or(0.0)),
        usd(cap_cents)
    )
}

/// One brake per dispatcher: it remembers whether the daily block was already logged.
#[derive(Default)]
pub struct SpendBrake {
    last_spend_block: Cell<bool>,
}

pub fn create_spend_brake() -> SpendBrake {
    SpendBrake::default()
}

impl SpendBrake {
    pub fn caps(&self, store: &dyn SpendStore) -> SpendCaps {
        store.get_spend_caps().map(|(per_task_cents, per_day_cents)| SpendCaps { per_task_cents, per_day_cents }).unwrap_or_default()
    }

    /// The per-machine brake over a rolling 24h window, as a reason.
    pub fn day_block(&self, store: &dyn SpendStore) -> Option<String> {
        let cap = self.caps(store).per_day_cents;
        if cap <= 0.0 {
            self.last_spend_block.set(false);
            return None;
        }
        let spent = store.spent_24h_cents().ok()?; // fail open
        if spent < cap {
            if self.last_spend_block.get() {
                store.log("coda ripartita: la spesa delle ultime 24 ore è rientrata sotto il tetto"); // allow-italian: dispatcher log
            }
            self.last_spend_block.set(false);
            return None;
        }
        let reason = format!("spesa: {} negli ultimi 24h su un tetto di {}", usd(spent), usd(cap)); // allow-italian: queue reason
        if !self.last_spend_block.get() {
            store.log(&format!("coda ferma \u{2014} {reason}")); // allow-italian: dispatcher log
        }
        self.last_spend_block.set(true);
        Some(reason)
    }

    /// The same brake as numbers for the board's chip, with no line in the log.
    pub fn day_stop(&self, store: &dyn SpendStore) -> Option<SpendStop> {
        let cap = self.caps(store).per_day_cents;
        if cap <= 0.0 {
            return None;
        }
        let spent = store.spent_24h_cents().ok()?;
        if spent < cap {
            return None;
        }
        let until_ms = store.clears_at_ms(cap).ok().flatten();
        Some(SpendStop { spent_cents: spent, cap_cents: cap, until_ms })
    }

    /// The per-card brake as a reason, for the resume.
    pub fn task_block(&self, store: &dyn SpendStore, spent_cents: Option<f64>) -> Option<String> {
        let cap = self.caps(store).per_task_cents;
        if cap <= 0.0 {
            return None;
        }
        over_task_spend_cap(spent_cents, cap).then(|| task_spend_message(spent_cents, cap))
    }
}

/// The counters of a session, as the transcript reader gives them.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_write_tokens: f64,
    #[serde(rename = "cacheWrite1hTokens")]
    pub cache_write_1h_tokens: f64,
    pub cache_read_tokens: f64,
    pub billable_tokens: f64,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionLedger {
    pub offset: SessionUsage,
    pub tokens: f64,
    pub cache_read: f64,
    /// This session's spend in cents, monotone.
    pub cost_cents: f64,
    /// Consumption that could not be priced.
    pub unpriced_cost_tokens: f64,
    pub model: Option<String>,
}

fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// How much the session cost, from the component deltas against the anchor.
pub fn book_session_cost(pricing: &dyn Pricing, s: &mut SessionLedger, reading: &SessionUsage) {
    let d = |now: f64, then: f64| (now - then).max(0.0);
    if let (Some(now), Some(then)) = (reading.cost_usd, s.offset.cost_usd) {
        s.cost_cents = s.cost_cents.max(round(d(now, then) * 100.0));
        return;
    }
    let model = match s.model.as_deref() {
        Some(model) if !model.is_empty() && pricing.has_price(model) => model.to_owned(),
        _ => {
            let tokens = pricing.cost_tokens(
                d(reading.billable_tokens, s.offset.billable_tokens),
                d(reading.cache_read_tokens, s.offset.cache_read_tokens),
            );
            s.unpriced_cost_tokens = s.unpriced_cost_tokens.max(tokens);
            return;
        }
    };
    // The one-hour writes are a subset of the writes; the price list wants disjoint shares.
    let write_1h = d(reading.cache_write_1h_tokens, s.offset.cache_write_1h_tokens);
    let write = d(reading.cache_write_tokens, s.offset.cache_write_tokens);
    let dollars = pricing.cost_with_cache(&CostParts {
        model,
        fresh_input_tokens: d(reading.input_tokens, s.offset.input_tokens),
        output_tokens: d(reading.output_tokens, s.offset.output_tokens),
        cache_creation_tokens: (write - write_1h).max(0.0),
        cache_creation_1h_tokens: write_1h,
        cache_read_tokens: d(reading.cache_read_tokens, s.offset.cache_read_tokens),
    });
    s.cost_cents = s.cost_cents.max(round(dollars * 100.0));
}
