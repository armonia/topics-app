//! `{:?}` of what the gate is handed must not spell a credential: a panic
//! message or a log line written by a host would carry it to disk.

use topics_gate::Headers;

#[test]
fn debug_of_the_headers_does_not_print_credentials() {
    let mut headers = Headers::default();
    headers.add("Cookie", "topics_device=made-up-session-token");
    headers.add("Authorization", "Bearer made-up-daemon-token");
    headers.add("X-Topics-Delegated-Capability", "made-up-capability");
    headers.add("Host", "topics.local");
    let printed = format!("{headers:?}");
    for secret in ["made-up-session-token", "made-up-daemon-token", "made-up-capability"] {
        assert!(!printed.contains(secret), "printed: {printed}");
    }
    assert!(printed.contains("topics.local"), "the rest stays readable: {printed}");
}
