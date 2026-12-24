//! `float_roundtrip` of `serde_json` is decided in this crate's Cargo.toml and
//! nowhere else: two builds that read a number differently answer differently.

use std::path::Path;

#[test]
fn a_decimal_is_read_back_to_the_last_bit() {
    // Without the feature `serde_json` reads this one unit off.
    for text in ["2.2250738585072011e-308", "0.30000000000000004", "1.0000000000000002", "123456789.12345678e-20"] {
        let read: f64 = serde_json::from_str(text).unwrap();
        assert_eq!(read.to_bits(), text.parse::<f64>().unwrap().to_bits(), "{text}");
    }
}

#[test]
fn no_other_crate_names_the_feature() {
    let native = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut others: Vec<_> = std::fs::read_dir(native).unwrap().flatten().map(|e| e.path().join("Cargo.toml")).collect();
    others.push(native.join("../server-rs/Cargo.toml"));
    for manifest in others {
        let Ok(text) = std::fs::read_to_string(&manifest) else { continue };
        let names_it = text.lines().any(|l| !l.trim_start().starts_with('#') && l.contains("float_roundtrip"));
        assert_eq!(names_it, manifest.parent().is_some_and(|p| p.ends_with("server-core")), "{}", manifest.display());
    }
}
