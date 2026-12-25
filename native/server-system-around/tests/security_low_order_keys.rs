//! A key of small order verifies a fixed signature over any message: it must
//! never be a licence key nor a person's key.

use std::collections::HashMap;

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use topics_server_system_around::security::{js, license, person_key};

/// The small order points of edwards25519, canonical encodings.
const SMALL_ORDER: [&str; 10] = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
    // Non-canonical spellings (y >= p), which `person-key-store.ts` lists too.
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

#[test]
fn a_licence_signed_by_nobody_is_not_valid() {
    let identity = js::unhex(SMALL_ORDER[0]);
    let env = HashMap::from([("TOPICS_LICENSE_PUBKEYS".to_string(), format!("weak:{}", URL_SAFE_NO_PAD.encode(&identity)))]);
    let keys = license::load_keys(&env, &license::BUILT_IN_KEYS);
    let body = URL_SAFE_NO_PAD.encode(r#"{"v":1,"iid":"inst","plan":"team","seats":500,"exp":9e12}"#);
    // R = the identity, S = 0: no private key involved.
    let signature = URL_SAFE_NO_PAD.encode([identity, vec![0u8; 32]].concat());
    let e = license::verify_token(&format!("{body}.{signature}"), &keys, "inst", 1000.0);
    assert_eq!(e.reason, license::Reason::BadSignature);
}

#[test]
fn a_small_order_point_is_not_a_person_key() {
    for hex in SMALL_ORDER {
        assert!(!person_key::is_public_key(&STANDARD.encode(js::unhex(hex))), "{hex} accepted");
    }
}
