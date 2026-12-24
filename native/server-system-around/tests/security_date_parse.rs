//! Expiry dates read as `Date.parse` reads them in Bun, across time zones and
//! clock changes. The expected numbers are Bun's, with `TZ=Europe/Rome`.
//! One test in this file: it sets the process time zone.
#![cfg(unix)]

use topics_server_system_around::security::js::date_parse;

#[test]
fn the_iso_forms_read_as_bun_reads_them() {
    std::env::set_var("TZ", "Europe/Rome");
    let cases: [(&str, Option<i64>); 24] = [
        ("2026-08-01T10:00:00Z", Some(1785578400000)),
        ("2026-08-01T10:00:00+02:00", Some(1785571200000)),
        ("2026-08-01T10:00:00+0200", Some(1785571200000)),
        ("2026-08-01T10:00:00", Some(1785571200000)),
        ("2026-08-01", Some(1785542400000)),
        ("2026-08-01 10:00", Some(1785571200000)),
        ("2026-08-01 10:00Z", Some(1785578400000)),
        ("2026-08-01 10:00+02:00", Some(1785571200000)),
        ("2026-08-01T10:00:00.5", Some(1785571200500)),
        ("2026-08-01T24:00:00Z", Some(1785628800000)),
        ("2026-02-30T00:00:00Z", Some(1772409600000)),
        ("2026-04-31 00:00:00", Some(1777586400000)),
        ("2026-02-30", Some(1772409600000)),
        ("2026-08", Some(1785542400000)),
        // The clock change: the hour that does not exist, and the one that happens twice.
        ("2026-03-29T02:30:00", Some(1774747800000)),
        ("2026-10-25T02:30:00", Some(1792888200000)),
        ("2026-02-32T00:00:00Z", None),
        ("2026-13-01T00:00:00Z", None),
        ("2026-08-01T24:00:01Z", None),
        ("2026-08-01T10:60:00Z", None),
        ("2026-08-01T10Z", None),
        ("2026-08-01T10:00:00 ", None),
        (" 2026-08-01T10:00:00Z", None),
        ("2026-08-01T10:00:00+02", None),
    ];
    let wrong: Vec<_> = cases.iter().filter(|(text, want)| date_parse(text) != *want).map(|(text, want)| (*text, *want, date_parse(text))).collect();
    assert!(wrong.is_empty(), "(text, Bun, Rust): {wrong:#?}");
}
