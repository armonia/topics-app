//! `lib/secret-redaction.ts` (SEC-02) as the engine takes it: owned values.

use serde_json::Value;
use topics_server_shared::server::secret_redaction as shared;

pub fn redact_secrets(text: &str) -> String {
    shared::redact_secrets(text).into_owned()
}

pub fn redact_deep(value: Value) -> Value {
    shared::redact_deep(&value).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_shared::server::secret_redaction::REDACTED;

    #[test]
    fn each_shape_of_secret_is_masked_and_a_plain_flag_is_not() {
        for (input, secret) in [
            ("sshpass -p 'hunter2' ssh host", "hunter2"),
            ("tool --password=abc123 x", "abc123"),
            ("mysql -u root -pTOPSECRET db", "TOPSECRET"),
            ("Authorization: Bearer abc.def", "abc.def"),
            ("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE"), // allow-secret: made-up input the redaction must hide
            ("key sk-ant-0123456789012345678901234", "sk-ant-0123456789012345678901234"), // allow-secret: made-up input the redaction must hide
        ] {
            let out = redact_secrets(input);
            assert!(!out.contains(secret) && out.contains(REDACTED), "{input} -> {out}");
        }
        for plain in ["git log -p", "grep -p x", "mysql -p"] {
            assert_eq!(redact_secrets(plain), plain);
        }
    }
}
