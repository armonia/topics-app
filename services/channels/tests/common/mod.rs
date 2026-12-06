//! Pezzi comuni dei test d'integrazione. Gli orari di certi test sono scritti a Roma, ma il codice segue il fuso del
//! dispositivo (`chrono::Local`): per non dipendere dal `TZ` della macchina si porta il dispositivo a Roma.
#![allow(dead_code)]
use chrono::TimeZone;

/// Porta il fuso del dispositivo a Roma, una volta, prima che un thread legga l'ora locale (`chrono::Local` la tiene in
/// cache per thread).
pub fn device_in_rome() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    // SAFETY: parte per primo, sotto Once, prima che qualunque thread del test legga l'ora locale
    ONCE.call_once(|| unsafe { std::env::set_var("TZ", "Europe/Rome") }); // tz-fixed: test
}

/// Millisecondi di un'ora di Roma di novembre 2026 (con il dispositivo già portato a Roma).
pub fn rome(d: u32, h: u32, m: u32) -> i64 {
    device_in_rome();
    chrono_tz::Europe::Rome.with_ymd_and_hms(2026, 11, d, h, m, 0).unwrap().timestamp_millis() // tz-fixed: test
}
