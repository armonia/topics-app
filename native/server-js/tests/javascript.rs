use serde_json::json;
use topics_server_js::*;

#[test]
fn u0085_is_not_a_space_and_the_byte_order_mark_is() {
    assert!(!is_space('\u{85}') && is_space('\u{feff}') && is_space('\u{a0}') && is_space('\u{2028}'));
    assert_eq!(js_trim("\u{feff} \u{85}x\u{85} "), "\u{85}x\u{85}");
    assert_eq!(trim_start("\u{85} x"), "\u{85} x");
    assert_eq!(trim_end("x \u{85}"), "x \u{85}");
    assert_eq!(string_to_number(" 7 "), 7.0);
    assert!(string_to_number("\u{85}7").is_nan() && parse_int("\u{85}7", None).is_nan() && parse_float("\u{85}7").is_nan());
}

#[test]
fn iso_texts_are_read_and_written_as_javascript_does() {
    let read = |text: &str| parse_iso(text).map(|d| d.utc_ms());
    assert_eq!(read("2026-01-02T03:04:05.007Z"), Some(1_767_323_045_007));
    assert_eq!(read("2026-01-02T04:04:05.0079+01:00"), Some(1_767_323_045_007));
    assert_eq!(read("2026-02-30"), read("2026-03-02"));
    assert_eq!(read("2026-01-01T24:00"), read("2026-01-02"));
    for no in ["2026-13-01", "2026-01-01T24:01", "2026-01-01T10", "2026-01-01T10:00+02", "2026-01-01x", "today"] {
        assert_eq!(read(no), None, "{no}");
    }
    for no in ["2026-01-01+02:00", "-000000-01-01T00:00Z", "+275760-09-13T00:00:00.001Z"] {
        assert_eq!(read(no), None, "{no}");
    }
    assert_eq!(read("+275760-09-13T00:00:00Z"), Some(MAX_DATE_MS));
    assert_eq!(read("2026-01-02Z"), read("2026-01-02"));
    assert!(!parse_iso("2026-02-30").is_some_and(|d| d.is_real_day()));
    assert_eq!(iso_time(-1), "1969-12-31T23:59:59.999Z");
    assert_eq!(iso_time(253_402_300_800_000), "+010000-01-01T00:00:00.000Z");
    assert_eq!(iso_checked(MAX_DATE_MS + 1), None);
}

#[test]
fn numbers_and_values_coerce_as_javascript_does() {
    assert_eq!((string_to_number("0x1A"), string_to_number("")), (26.0, 0.0));
    assert!(string_to_number("inf").is_nan() && string_to_number("0x").is_nan());
    assert_eq!((parse_int("12px", None), parse_int("0x1f", None), parse_int("0x1f", Some(10))), (12.0, 31.0, 0.0));
    assert_eq!((parse_float("1.5e2ms"), parse_float(".5.1")), (150.0, 0.5));
    assert_eq!((round(2.5), round(-2.5), round(0.499_999_999_999_999_94)), (3.0, -2.0, 0.0));
    assert_eq!((to_fixed(1.005, 2), to_fixed(2.5, 0), to_fixed(-1.25, 1)), ("1.00".into(), "3".into(), "-1.3".into()));
    assert_eq!(string(&json!([1.0, null, [true], {}])), "1,,true,[object Object]");
    assert_eq!((to_number(None).is_nan(), to_number(Some(&json!([" 4 "])))), (true, 4.0));
    assert!(!truthy(&json!(0)) && !truthy(&json!("")) && truthy(&json!([])) && !truthy_opt(None));
}

#[test]
fn units_are_counted_as_javascript_counts_them() {
    assert_eq!((utf16_len("a😀"), utf16_head("a😀b", 2), utf16_tail("a😀b", 2)), (3, "a", "b"));
    assert_eq!((utf16_head_lossy("a😀b", 2), utf16_head_lossy("a😀b", 3)), ("a\u{fffd}".into(), "a😀".into()));
}

#[cfg(feature = "local-time")]
#[test]
fn a_time_without_a_zone_is_local() {
    let wall = parse_iso("2026-06-01T12:00").map(|d| d.wall_ms()).unwrap();
    let at = parse_iso("2026-06-01T12:00").and_then(|d| d.instant_or(local_instant)).unwrap();
    assert_eq!(local_offset_ms(at), Some(wall - at));
    assert_eq!(parse_iso_day("2026-06"), None);
}

#[test]
fn a_whole_number_is_written_without_a_fraction() {
    let written = [10.0, -0.0, 2.5, f64::NAN, f64::INFINITY, 1e300].map(|n| json_number(n).to_string());
    assert_eq!(written, ["10", "0", "2.5", "null", "null", "1e+300"].map(String::from));
    assert_eq!((whole(3.0), whole(3.5), whole(1e300)), (Some(3), None, None));
}
