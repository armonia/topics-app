//! A passkey made in the test (ES256), signing as the phone's does: the same
//! `authenticatorData`, `clientDataJSON` and DER signature WebAuthn gives.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::pkcs8::EncodePublicKey;
use sha2::{Digest, Sha256};

/// What one administrator confirmation signs: the command to the character and
/// the one request (`nonce`) it was asked for.
pub fn admin_challenge(nonce: &str, cwd: &str, command: &str) -> [u8; 32] {
    Sha256::digest(format!("topics-admin-run\nv1\n{nonce}\n{cwd}\n{command}")).into()
}

pub struct FakePasskey {
    key: SigningKey,
    pub rp_id: String,
}

/// The four fields of one assertion, base64url.
#[derive(Clone)]
pub struct Assertion {
    pub credential_id: String,
    pub authenticator_data: String,
    pub client_data: String,
    pub signature: String,
}

/// User present and user verified.
pub const VERIFIED: u8 = 0x05;

impl FakePasskey {
    pub fn new(seed: u8, rp_id: &str) -> Self {
        Self { key: SigningKey::from_slice(&[seed; 32]).unwrap(), rp_id: rp_id.to_string() }
    }

    pub fn credential_id(&self) -> String {
        B64.encode(Sha256::digest(self.key.verifying_key().to_sec1_bytes()))
    }

    /// The line of the root owned `person-passkeys` file: the passkey, its site
    /// and the exact origin it was registered on.
    pub fn entry(&self, origin: &str) -> String {
        let der = p256::PublicKey::from(self.key.verifying_key()).to_public_key_der().unwrap();
        format!("{}:{}:{}:{}", self.credential_id(), B64.encode(der.as_bytes()), self.rp_id, B64.encode(origin))
    }

    pub fn sign(&self, challenge: &[u8], origin: &str, flags: u8) -> Assertion {
        self.sign_client(challenge, origin, flags, "")
    }

    /// `extra`: more members of `clientDataJSON`, each with its leading comma.
    pub fn sign_client(&self, challenge: &[u8], origin: &str, flags: u8, extra: &str) -> Assertion {
        let mut auth = Sha256::digest(&self.rp_id).to_vec();
        auth.extend([flags, 0, 0, 0, 1]);
        let client = format!(r#"{{"type":"webauthn.get","challenge":"{}","origin":"{origin}"{extra}}}"#, B64.encode(challenge));
        let signed = [&auth[..], &Sha256::digest(client.as_bytes())].concat();
        let signature: Signature = self.key.sign(&signed);
        Assertion {
            credential_id: self.credential_id(),
            authenticator_data: B64.encode(&auth),
            client_data: B64.encode(&client),
            signature: B64.encode(signature.to_der().as_bytes()),
        }
    }
}
