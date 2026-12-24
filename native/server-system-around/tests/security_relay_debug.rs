//! What holds a secret must not print it: `{:?}` ends up in logs and panics.

use topics_server_system_around::integrations::mac_bridge_relay::{RelayAsk, RelayBridge};

#[test]
fn debug_does_not_print_the_relay_secret_nor_a_card_key() {
    let bridge = RelayBridge { enabled: true, secret: b"my-relay-secret".to_vec(), max_file_bytes: 1 };
    let printed = format!("{bridge:?}");
    // A byte vector prints as numbers: the secret is there all the same.
    assert!(!printed.contains(&format!("{:?}", bridge.secret)), "{printed}");

    let ask: RelayAsk = serde_json::from_str(r#"{"id":"1","key":"card-key-abc123","tool":"read_file"}"#).unwrap();
    let printed = format!("{ask:?}");
    assert!(!printed.contains("card-key-abc123"), "{printed}");
}
