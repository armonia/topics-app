//! The spend brake, born off: both caps at zero mean unlimited
//! (`task-dispatcher-spend-cap.ts`). It fails open and refuses the next turn,
//! never cuts a running one.

use std::cell::Cell;

use serde::{Deserialize, Serialize};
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

/// `shared/usage-amount.ts` as the brake writes it: in Italian, and for work
/// nobody pays per call (a share of an account's week, or tokens).
pub mod words {
    use topics_server_core::js;

    /// `toLocaleString("it-IT")` with `min..=max` decimals.
    fn it_number(n: f64, min: usize, max: usize) -> String {
        let exact = n.abs().to_string();
        let (int, fraction) = exact.split_once('.').unwrap_or((&exact, ""));
        let mut digits: Vec<u8> = int.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(max)).collect();
        // `toLocaleString` rounds the shortest decimal form of the double, ties away from zero.
        if fraction.as_bytes().get(max).is_some_and(|d| *d >= b'5') {
            let at = digits.len() - digits.iter().rev().take_while(|d| **d == b'9').count();
            digits[at..].fill(b'0');
            match at.checked_sub(1) {
                Some(last) => digits[last] += 1,
                None => digits.insert(0, b'1'),
            }
        }
        let point = digits.len() - max;
        let mut out = String::from(if n < 0.0 { "-" } else { "" });
        for (i, d) in digits[..point].iter().enumerate() {
            // Italian groups from five digits up.
            if i > 0 && point > 4 && (point - i) % 3 == 0 {
                out.push('.');
            }
            out.push(char::from(*d));
        }
        let keep = digits[point..].iter().rposition(|d| *d != b'0').map_or(0, |last| last + 1).max(min);
        if keep > 0 {
            out.push(',');
            out.extend(digits[point..point + keep].iter().map(|d| char::from(*d)));
        }
        out
    }

    fn math_round(x: f64) -> f64 {
        let floor = x.floor();
        if x - floor >= 0.5 { floor + 1.0 } else { floor }
    }

    /// `quotaShare`.
    fn quota_share(pct: f64) -> String {
        if pct < 0.01 {
            return format!("<{}%", it_number(0.01, 2, 2));
        }
        let digits = if math_round(pct * 100.0) >= 100.0 { 1 } else { 2 };
        format!("\u{2248}{}%", it_number(pct, digits, digits))
    }

    /// `shortTokens`.
    fn short_tokens(n: f64) -> String {
        let rounded = math_round(n);
        if rounded >= 999_500.0 {
            format!("{} M", it_number(n / 1e6, 0, 1))
        } else if rounded >= 10_000.0 {
            format!("{} k", js::number(math_round(n / 1e3)))
        } else if rounded >= 1_000.0 {
            format!("{} k", it_number(n / 1e3, 0, 1))
        } else {
            js::number(rounded)
        }
    }

    fn positive(n: Option<f64>) -> Option<f64> {
        n.filter(|n| n.is_finite() && *n > 0.0)
    }

    /// `usageWords` of a list price and the tokens behind it.
    fn usage_words(list_cents: Option<f64>, points_per_usd: Option<f64>, tokens: Option<f64>) -> Option<String> {
        let pct = positive(list_cents).zip(positive(points_per_usd)).map(|(cents, rate)| cents / 100.0 * rate);
        match pct.filter(|p| p.is_finite()) {
            Some(pct) => Some(format!("{} sett.", quota_share(pct))),
            None => positive(tokens).map(|t| format!("{} token", short_tokens(t))),
        }
    }

    /// `spendWords`: a spend and the cap it hit in one unit; without a rate the
    /// cap is the tokens those cents would have bought at this spend's own mix.
    pub fn spend_words(spent_cents: f64, cap_cents: f64, tokens: Option<f64>, points_per_usd: Option<f64>) -> (Option<String>, Option<String>) {
        let spent = usage_words(Some(spent_cents), points_per_usd, tokens);
        if positive(points_per_usd).is_some() {
            return (spent, usage_words(Some(cap_cents), points_per_usd, None));
        }
        let bought = positive(tokens).zip(positive(Some(spent_cents))).map(|(t, cents)| t * cap_cents / cents);
        (spent, usage_words(None, None, bought).map(|cap| format!("\u{2248}{cap}")))
    }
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

pub fn task_spend_message(spent_cents: Option<f64>, cap_cents: f64, tokens: Option<f64>, points_per_usd: Option<f64>) -> String {
    let figures = match words::spend_words(spent_cents.unwrap_or(0.0), cap_cents, tokens, points_per_usd) {
        (Some(spent), Some(cap)) => format!(": {spent} su un tetto di {}", cap.strip_suffix('.').unwrap_or(&cap)), // allow-italian: card thread text
        _ => String::new(),
    };
    format!("Tetto di consumo per card raggiunto{figures}. Il turno successivo non parte. Alza il tetto dalle impostazioni della board, oppure chiudi la card.") // allow-italian: card thread text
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
                store.log("coda ripartita: il consumo delle ultime 24 ore è rientrato sotto il tetto"); // allow-italian: dispatcher log
            }
            self.last_spend_block.set(false);
            return None;
        }
        let reason = match words::spend_words(spent, cap, store.tokens_24h(), store.points_per_usd()) {
            (Some(spent), Some(cap)) => format!("consumo: {spent} nelle ultime 24h su un tetto di {cap}"), // allow-italian: queue reason
            _ => "consumo: oltre il tetto delle ultime 24h".to_owned(), // allow-italian: queue reason
        };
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
    pub fn task_block(&self, store: &dyn SpendStore, spent_cents: Option<f64>, tokens: Option<f64>) -> Option<String> {
        let cap = self.caps(store).per_task_cents;
        if cap <= 0.0 {
            return None;
        }
        over_task_spend_cap(spent_cents, cap).then(|| task_spend_message(spent_cents, cap, tokens, store.points_per_usd()))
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
