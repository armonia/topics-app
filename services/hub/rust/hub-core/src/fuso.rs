//! Il fuso del dispositivo. L'utente viaggia col Mac e il fuso di sistema cambia da solo: ogni orario che gli arriva,
//! o che decide quando gli arriva qualcosa, segue quello. Il servizio resta su per giorni e la cache del fuso della
//! libc non vede il cambio: il nome si rilegge a ogni uso (`$TZ`, poi il collegamento `/etc/localtime`, poi UTC) e si
//! passa alla libc con `setenv`+`tzset`+`localtime_r`.
//! Scelta: la libc e non chrono-tz. chrono-tz porta le sue regole (IANA), la libc quelle del Mac: sono le stesse che
//! mostra l'orologio dell'utente, e qui divergono davvero (Africa/Casablanca a fine 2026: +00 sul Mac, +01 in chrono-tz).
//! Un orario che non torna con l'orologio sul suo schermo è l'errore che questo modulo deve evitare.
use std::sync::Mutex;

/// `setenv`/`tzset` toccano lo stato globale della libc: una chiamata alla volta.
pub(crate) static LIBC_TZ: Mutex<()> = Mutex::new(());

unsafe extern "C" {
    fn tzset();
}

const ZONEINFO: [&str; 3] = ["/var/db/timezone/zoneinfo", "/usr/share/zoneinfo", "/usr/share/lib/zoneinfo"];

fn known(name: &str) -> bool {
    !name.is_empty() && !name.contains("..") && !name.starts_with('/') && ZONEINFO.iter().any(|d| std::path::Path::new(d).join(name).is_file())
}

/// Nome del fuso del dispositivo: `$TZ` se è un nome valido, poi `/etc/localtime` (il testo dopo «zoneinfo/»), poi UTC.
/// Mai un fuso fisso come ripiego.
pub fn device_zone() -> String {
    let _g = LIBC_TZ.lock().unwrap_or_else(|e| e.into_inner());
    device_zone_locked()
}

fn device_zone_locked() -> String {
    if let Ok(t) = std::env::var("TZ") {
        let t = t.trim().trim_start_matches(':');
        if known(t) {
            return t.to_string();
        }
    }
    if let Ok(p) = std::fs::read_link("/etc/localtime") {
        if let Some((_, name)) = p.to_string_lossy().rsplit_once("zoneinfo/") {
            if known(name) {
                return name.to_string();
            }
        }
    }
    "UTC".to_string()
}

/// Data e ora a muro di un istante.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Local {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: i64,
    pub minute: i64,
    /// 0 = domenica.
    pub weekday: i64,
}

/// Ora a muro di un istante (ms UTC) in un fuso dato per nome.
pub fn local_in(ms: f64, zone: &str) -> Local {
    let _g = LIBC_TZ.lock().unwrap_or_else(|e| e.into_inner());
    local_in_locked(ms, zone)
}

fn local_in_locked(ms: f64, zone: &str) -> Local {
    let secs = (ms / 1000.0).floor() as libc::time_t;
    let old = std::env::var_os("TZ");
    // SAFETY: l'accesso a TZ dal nostro codice è serializzato dal Mutex; il valore vecchio si rimette prima di uscire
    unsafe {
        std::env::set_var("TZ", zone);
        tzset();
    }
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let ok = !unsafe { libc::localtime_r(&secs, &mut tm) }.is_null();
    unsafe {
        match old {
            Some(v) => std::env::set_var("TZ", v),
            None => std::env::remove_var("TZ"),
        }
        tzset();
    }
    if !ok {
        return Local { year: 1970, month: 1, day: 1, hour: 0, minute: 0, weekday: 4 };
    }
    Local { year: tm.tm_year as i64 + 1900, month: tm.tm_mon as u32 + 1, day: tm.tm_mday as u32, hour: tm.tm_hour as i64, minute: tm.tm_min as i64, weekday: tm.tm_wday as i64 }
}

/// Ora a muro di un istante nel fuso del dispositivo, riletto a ogni chiamata.
pub fn local(ms: f64) -> Local {
    // la lettura di $TZ e il cambio temporaneo stanno sotto lo stesso lucchetto: nessuno vede il valore transitorio
    let _g = LIBC_TZ.lock().unwrap_or_else(|e| e.into_inner());
    let zone = device_zone_locked();
    local_in_locked(ms, &zone)
}

/// Giorno di calendario (`AAAA-MM-GG`) di un istante nel fuso dato.
pub fn day_in(ms: f64, zone: &str) -> String {
    day_text(local_in(ms, zone))
}

fn day_text(l: Local) -> String {
    format!("{:04}-{:02}-{:02}", l.year, l.month, l.day)
}

/// Giorno di calendario nel fuso del dispositivo.
pub fn local_day(ms: f64) -> String {
    day_text(local(ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_turns_at_local_midnight_in_each_zone() {
        // 14/11/2026 23:30 UTC e 14/07/2026 22:30 UTC (a Roma, in CEST, è già il 15)
        let (nov, jul) = (1794699000000.0, 1784068200000.0);
        // tz-fixed: test, i fusi sono il punto del test
        let cases = [(nov, "Europe/Rome", "2026-11-15"), (nov, "Africa/Casablanca", "2026-11-14"), (nov, "America/New_York", "2026-11-14"), (jul, "Europe/Rome", "2026-07-15")];
        for (t, zone, want) in cases {
            assert_eq!(day_in(t, zone), want, "{zone}");
        }
    }

    #[test]
    fn unknown_zone_names_are_not_taken() {
        assert!(!known("Nope/Nowhere"));
        assert!(!known("../etc/passwd"));
        assert!(known("UTC"));
    }
}
