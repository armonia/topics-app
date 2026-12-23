//! Il testo di un avviso esce all'ora locale del dispositivo, riletta da `$TZ` a ogni uso. Test in un processo suo:
//! l'ambiente è del processo e gli altri test leggono lo stesso fuso.
use hub_service::reads::clock::{wall, wall_in};
use std::sync::Mutex;

/// `wall_in` cambia `$TZ` per un istante e l'altro test lo scrive: uno alla volta.
static ENV: Mutex<()> = Mutex::new(());

// Valori di riferimento scritti da Node (Intl, timeZone Europe/Rome).
#[test]
fn wall_clock_matches_intl() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    // tz-fixed: test, valori scritti da Node con questo fuso
    let rome = "Europe/Rome";
    let w = wall_in(1_794_386_640_000.0, rome); // 2026-11-11T08:44Z
    assert_eq!((w.weekday_short(), w.dm(), w.hm()), ("mer", "11/11".to_string(), "09:44".to_string()));
    assert_eq!(w.short_stamp(), "11/11/26, 09:44");
    assert_eq!(w.weekday_stamp(), "mer 11/11, 09:44");
    // 2026-03-29T00:30Z: gli orologi si spostano alle 01:00Z, ancora CET
    assert_eq!(wall_in(1_774_744_200_000.0, rome).weekday_stamp(), "dom 29/03, 01:30");
    // 2026-10-25T23:59Z: CET di nuovo dalle 01:00Z di quella domenica
    assert_eq!(wall_in(1_792_972_740_000.0, rome).weekday_stamp(), "lun 26/10, 00:59");
    assert_eq!(wall_in(1_767_589_500_000.0, rome).weekday_stamp(), "lun 05/01, 06:05");
    assert_eq!(wall_in(4_102_444_800_000.0, rome).weekday_stamp(), "ven 01/01, 01:00");
}

#[test]
fn alert_text_follows_the_device_zone() {
    let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
    let at = 1_794_698_700_000.0; // 2026-11-14T23:25Z
    // tz-fixed: test, i tre fusi sono il punto del test
    for (name, want) in [("Europe/Rome", "15/11/26, 00:25"), ("Africa/Casablanca", "14/11/26, 23:25"), ("America/New_York", "14/11/26, 18:25")] {
        // SAFETY: un solo test in questo processo, nessun altro thread scrive l'ambiente
        unsafe { std::env::set_var("TZ", name) };
        assert_eq!(wall(at).short_stamp(), want, "{name}");
        assert_eq!(wall(at).hm(), &want[10..], "{name}");
    }
    // il fuso cambia mentre il processo è su: la lettura dopo vede il nuovo
    unsafe { std::env::set_var("TZ", "Asia/Tokyo") };
    assert_eq!(wall(at).hm(), "08:25");
}
