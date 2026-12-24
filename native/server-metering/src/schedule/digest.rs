//! `server/digest/schedule.ts`: when the digest goes out.

use std::collections::HashSet;

use crate::schedule::deliver::settings::{is_quiet_now, local_clock, QuietHours};

pub struct DigestState {
    /// When the last digest was sent.
    pub at: i64,
    /// `(key, signature)` of what it carried.
    pub map: Vec<(String, String)>,
}

pub struct DigestAsk<'a> {
    pub now: i64,
    pub tz: Option<&'a str>,
    pub hours: &'a [u32],
    pub quiet: Option<&'a QuietHours>,
    pub state: Option<&'a DigestState>,
    /// `(key, signature)` of what waits now.
    pub items: &'a [(String, String)],
    pub device_zone: &'a str,
}

/// The due slot, `YYYY-MM-DD@HH`.
pub fn due_now(ask: &DigestAsk) -> Result<Option<String>, String> {
    if ask.hours.is_empty() || ask.items.is_empty() || is_quiet_now(ask.quiet, ask.now, ask.device_zone)? {
        return Ok(None);
    }
    let (minute, day) = local_clock(ask.now, ask.tz, ask.device_zone)?;
    let Some(hour) = ask.hours.iter().copied().filter(|h| h * 60 <= minute).max() else { return Ok(None) };
    let slot = format!("{day}@{hour:02}");
    let Some(state) = ask.state else { return Ok(Some(slot)) };
    let (sent_minute, sent_day) = local_clock(state.at, ask.tz, ask.device_zone)?;
    if sent_day != day {
        return Ok(Some(slot));
    }
    if sent_minute >= hour * 60 {
        return Ok(None);
    }
    let carried: HashSet<String> = state.map.iter().map(|(k, s)| format!("{k}|{s}")).collect();
    Ok(ask.items.iter().any(|(k, s)| !carried.contains(&format!("{k}|{s}"))).then_some(slot))
}
