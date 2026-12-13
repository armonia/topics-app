//! Il fuso del dispositivo. il proprietario viaggia col Mac e il fuso di sistema cambia da solo: ogni orario che gli arriva,
//! o che decide quando gli arriva qualcosa, segue quello.
//!
//! «Ora del dispositivo» si calcola SEMPRE con la tabella del sistema operativo (`chrono::Local`, che legge `$TZ` o il
//! TZif di `/etc/localtime` e li ricarica da sé), mai con una tabella inclusa nel programma: chrono-tz 0.10 ha tzdata
//! vecchia e a Casablanca dà un'ora in più del Mac (tzdata 2026f, +00 dal 20/09/2026). La tabella inclusa vale solo per
//! un fuso con nome e regole stabili (Europe/Rome per i clienti) e per leggere un dato scritto da un programma che usa
//! la stessa tabella (il fuso fra parentesi di un errore di Claude Code, che è Node).
use chrono::{DateTime, FixedOffset, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use croner::Cron;

#[cfg(test)]
thread_local! {
    static PIN: std::cell::Cell<Option<Tz>> = const { std::cell::Cell::new(None) };
}

/// Solo nei test: fissa il fuso del dispositivo per il thread corrente su un fuso con nome, così un test che non prova
/// il fuso non dipende da `$TZ` della macchina né da un altro test che lo cambia.
#[cfg(test)]
pub(crate) fn pin(tz: Tz) {
    PIN.with(|p| p.set(Some(tz)));
}

/// Il fuso in cui si legge o si scrive un'ora: quello del dispositivo (sempre riletto dal sistema) o uno con nome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
    Device,
    Named(Tz),
}

/// Il fuso di un job: `None`, vuoto e «local» sono quello del dispositivo; un nome IANA vale per sé; altro è `None`.
pub fn zone(name: Option<&str>) -> Option<Zone> {
    match name.map(str::trim) {
        None | Some("") => Some(Zone::Device),
        Some(n) if n.eq_ignore_ascii_case("local") => Some(Zone::Device),
        Some(n) => n.parse().ok().map(Zone::Named),
    }
}

/// Il nome del fuso del dispositivo: `$TZ`, poi il collegamento `/etc/localtime` (il testo dopo «zoneinfo/»), poi UTC.
/// Serve solo a mostrarlo: l'ora non passa mai da qui.
pub fn device_name() -> String {
    #[cfg(test)]
    if let Some(z) = PIN.with(|p| p.get()) {
        return z.name().to_string();
    }
    if let Some(t) = std::env::var("TZ").ok().map(|t| t.trim().trim_start_matches(':').to_string()).filter(|t| !t.is_empty()) {
        return t;
    }
    if let Ok(p) = std::fs::read_link("/etc/localtime") {
        let p = p.to_string_lossy().into_owned();
        if let Some((_, name)) = p.rsplit_once("zoneinfo/") {
            if !name.is_empty() {
                return name.to_string();
            }
        }
    }
    "UTC".to_string()
}

impl Zone {
    /// L'ora a muro di un istante.
    pub fn wall(self, t: DateTime<Utc>) -> NaiveDateTime {
        match self {
            Zone::Named(tz) => t.with_timezone(&tz).naive_local(),
            Zone::Device => {
                #[cfg(test)]
                if let Some(tz) = PIN.with(|p| p.get()) {
                    return t.with_timezone(&tz).naive_local();
                }
                t.with_timezone(&Local).naive_local()
            }
        }
    }

    /// Un istante con lo scarto di questo fuso in quel momento (per scrivere un orario ISO come lo leggerebbe una persona).
    pub fn at(self, t: DateTime<Utc>) -> DateTime<FixedOffset> {
        match self {
            Zone::Named(tz) => t.with_timezone(&tz).fixed_offset(),
            Zone::Device => {
                #[cfg(test)]
                if let Some(tz) = PIN.with(|p| p.get()) {
                    return t.with_timezone(&tz).fixed_offset();
                }
                t.with_timezone(&Local).fixed_offset()
            }
        }
    }

    /// Il giorno a muro di un istante.
    pub fn date(self, t: DateTime<Utc>) -> NaiveDate {
        self.wall(t).date()
    }

    /// L'ora a muro di un istante scritta con un formato strftime («%H:%M»).
    pub fn format(self, t: DateTime<Utc>, fmt: &str) -> String {
        self.wall(t).format(fmt).to_string()
    }

    /// Lo stesso, da millisecondi; vuoto se fuori scala.
    pub fn format_ms(self, ms: i64, fmt: &str) -> String {
        DateTime::from_timestamp_millis(ms).map(|t| self.format(t, fmt)).unwrap_or_default()
    }

    /// Dall'ora a muro all'istante; con un'ora ripetuta (cambio d'ora) la prima, `None` se l'ora non esiste.
    pub fn from_wall(self, n: NaiveDateTime) -> Option<DateTime<Utc>> {
        match self {
            Zone::Named(tz) => tz.from_local_datetime(&n).earliest().map(|t| t.with_timezone(&Utc)),
            Zone::Device => {
                #[cfg(test)]
                if let Some(tz) = PIN.with(|p| p.get()) {
                    return tz.from_local_datetime(&n).earliest().map(|t| t.with_timezone(&Utc));
                }
                Local.from_local_datetime(&n).earliest().map(|t| t.with_timezone(&Utc))
            }
        }
    }

    /// L'ultimo istante prima di `before` (escluso) che il cron esprime secondo l'ora a muro di questo fuso.
    pub fn prev_cron(self, cron: &Cron, before: DateTime<Utc>) -> Result<DateTime<Utc>, String> {
        let err = |e: croner::errors::CronError| e.to_string();
        match self {
            Zone::Named(tz) => cron.find_previous_occurrence(&before.with_timezone(&tz), false).map(|t| t.with_timezone(&Utc)).map_err(err),
            Zone::Device => {
                #[cfg(test)]
                if let Some(tz) = PIN.with(|p| p.get()) {
                    return cron.find_previous_occurrence(&before.with_timezone(&tz), false).map(|t| t.with_timezone(&Utc)).map_err(err);
                }
                cron.find_previous_occurrence(&before.with_timezone(&Local), false).map(|t| t.with_timezone(&Utc)).map_err(err)
            }
        }
    }

    /// Il prossimo istante dopo `after` (escluso) che il cron esprime secondo l'ora a muro di questo fuso.
    pub fn next_cron(self, cron: &Cron, after: DateTime<Utc>) -> Result<DateTime<Utc>, String> {
        let err = |e: croner::errors::CronError| e.to_string();
        match self {
            Zone::Named(tz) => cron.find_next_occurrence(&after.with_timezone(&tz), false).map(|t| t.with_timezone(&Utc)).map_err(err),
            Zone::Device => {
                #[cfg(test)]
                if let Some(tz) = PIN.with(|p| p.get()) {
                    return cron.find_next_occurrence(&after.with_timezone(&tz), false).map(|t| t.with_timezone(&Utc)).map_err(err);
                }
                cron.find_next_occurrence(&after.with_timezone(&Local), false).map(|t| t.with_timezone(&Utc)).map_err(err)
            }
        }
    }
}

/// Solo nei test: il dispositivo in un fuso vero, letto dal sistema come in servizio (non dalla tabella inclusa).
#[cfg(test)]
pub(crate) mod prova {
    use std::process::Command;
    use std::sync::Mutex;

    /// Chi cambia `$TZ` lo fa tenendo questo: i test girano in parallelo nello stesso processo.
    pub(crate) static ENV: Mutex<()> = Mutex::new(());

    /// L'ora a muro secondo il sistema operativo: `date`, non la libreria che usa il codice.
    pub(crate) fn date_wall(zone: &str, sec: i64, fmt: &str) -> String {
        // BSD date (macOS) legge l'istante con `-r`, GNU date (Linux, i runner della CI) con `-d @`: lo stesso istante in tutti e due.
        let at = if cfg!(target_os = "macos") { vec!["-r".to_string(), sec.to_string()] } else { vec!["-d".to_string(), format!("@{sec}")] };
        let out = Command::new("date").env("TZ", zone).args(&at).arg(format!("+{fmt}")).output().expect("date");
        assert!(out.status.success(), "date {at:?} con TZ={zone}");
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    /// Esegue `f` in un thread nuovo con `$TZ` = `zone`: la cache di `chrono::Local` è per thread e ricontrolla `$TZ` solo
    /// dopo un secondo, quindi un thread nuovo per ogni fuso è l'unico modo di leggerlo sicuro. Va chiamata tenendo `ENV`.
    pub(crate) fn in_zone<F: FnOnce() + Send + 'static>(zone: &'static str, f: F) {
        // SAFETY: l'accesso all'ambiente è serializzato da ENV, nessun altro test lo scrive
        unsafe { std::env::set_var("TZ", zone) };
        std::thread::spawn(f).join().unwrap_or_else(|_| panic!("{zone}: il thread è caduto"));
    }

    /// Rimette `$TZ` com'era prima del test.
    pub(crate) fn restore(old: Option<String>) {
        match old {
            Some(v) => unsafe { std::env::set_var("TZ", v) },
            None => unsafe { std::env::remove_var("TZ") },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::prova::{ENV, date_wall, in_zone, restore};
    use super::*;
    use chrono::Timelike;
    use croner::parser::{CronParser, Seconds};

    #[test]
    fn device_zone_follows_the_operating_system_in_every_zone() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var("TZ").ok();
        let cron = CronParser::builder().seconds(Seconds::Optional).build().parse("0 9,14,19 * * *").unwrap();
        // tz-fixed: test, i tre fusi sono il punto del test
        for name in ["Europe/Rome", "Africa/Casablanca", "America/New_York"] {
            let cron = cron.clone();
            in_zone(name, move || {
                let fixed = Utc.with_ymd_and_hms(2026, 11, 28, 20, 40, 0).unwrap();
                let now = Utc::now();
                for t in [fixed, now] {
                    // (a) l'ora a muro del dispositivo è quella del sistema
                    let want = date_wall(name, t.timestamp(), "%Y-%m-%dT%H:%M");
                    assert_eq!(Zone::Device.format(t, "%Y-%m-%dT%H:%M"), want, "{name}: ora a muro");
                    assert_eq!(device_name(), name);
                    // (b) il cron «0 9,14,19» con tz local scatta alle 09:00 a muro secondo il sistema
                    let s = crate::cron::Schedule::Cron { expr: "0 9,14,19 * * *".into(), tz: Some("local".into()) };
                    // dalla mezzanotte a muro del sistema, il prossimo scatto è alle 09:00
                    let day = date_wall(name, t.timestamp(), "%Y-%m-%d");
                    let midnight = Zone::Device.from_wall(NaiveDate::parse_from_str(&day, "%Y-%m-%d").unwrap().and_hms_opt(0, 5, 0).unwrap()).unwrap();
                    let w = crate::cron::next_wait(&s, midnight).unwrap().unwrap();
                    let fire = midnight + chrono::Duration::from_std(w).unwrap();
                    assert_eq!(date_wall(name, fire.timestamp(), "%H:%M"), "09:00", "{name}: 9:00 a muro secondo date");
                    // e da un istante qualunque il prossimo scatto cade su 9, 14 o 19 a muro secondo date
                    let next = Zone::Device.next_cron(&cron, t).unwrap();
                    let hm = date_wall(name, next.timestamp(), "%H:%M");
                    assert!(["09:00", "14:00", "19:00"].contains(&hm.as_str()), "{name}: prossimo scatto {hm}");
                    assert!(next > t && next - t <= chrono::Duration::hours(24), "{name}: scatto troppo lontano");
                    // (c) l'etichetta di stato è la stessa di date
                    assert_eq!(crate::tick::clock_label(t.timestamp_millis()), date_wall(name, t.timestamp(), "%H:%M"), "{name}: etichetta");
                }
            });
        }
        restore(old);
    }

    #[test]
    fn zone_names_resolve_and_a_named_zone_does_not_follow_the_device() {
        // tz-fixed: test
        assert_eq!(zone(Some("Asia/Tokyo")), Some(Zone::Named(chrono_tz::Asia::Tokyo)));
        for n in [None, Some(""), Some("local"), Some(" LOCAL ")] {
            assert_eq!(zone(n), Some(Zone::Device));
        }
        assert_eq!(zone(Some("Marte/Olimpo")), None);
        let t = Utc.with_ymd_and_hms(2026, 7, 1, 12, 0, 0).unwrap();
        // tz-fixed: test
        assert_eq!(Zone::Named(chrono_tz::Europe::Rome).wall(t).hour(), 14);
    }

    #[test]
    fn a_pinned_device_zone_is_used_by_every_method() {
        pin(chrono_tz::America::New_York); // tz-fixed: test
        let t = Utc.with_ymd_and_hms(2026, 11, 28, 20, 40, 0).unwrap();
        assert_eq!(Zone::Device.format(t, "%H:%M"), "15:40");
        assert_eq!(device_name(), "America/New_York"); // tz-fixed: test
        let n = Zone::Device.wall(t);
        assert_eq!(Zone::Device.from_wall(n), Some(t));
    }
}
