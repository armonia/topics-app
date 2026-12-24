//! `isVerifiedPerson` (`server/lib/person-signature.ts`), the part that needs no
//! signature: who signs a write and whether a key is registered. Verifying a
//! signature or a passkey is not ported (`server-shared::person_signature`), and
//! a request that would need it gets [`Verdict::Unverifiable`], never a yes.

use std::path::Path;

/// What the request and this computer say, gathered by the caller.
pub struct Facts<'a> {
    /// `X-Topics-Action-Origin`.
    pub origin_mark: Option<&'a str>,
    /// `authorization`, `x-daemon-token`, `x-gateway-token`, `x-agent-token` or a
    /// session token carries something.
    pub agent_credential: bool,
    /// The request's cookie is a live owner device, not confined to anything.
    pub paired_owner_device: bool,
    pub passkey_header: bool,
    pub signature_header: bool,
    /// `TOPICS_REQUIRE_PERSON_SIGNATURE=1`.
    pub signature_required: bool,
    pub home: &'a Path,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Verdict {
    Person,
    NotThePerson,
    /// Only a signature can tell, and this build cannot check one.
    Unverifiable,
}

/// The root-owned file that anchors the key on macOS; none elsewhere.
const ROOT_ANCHOR: Option<&str> = if cfg!(target_os = "macos") { Some("/Library/Application Support/Topics/person-key.pub") } else { None };

/// Is a usable public key registered? 32 raw bytes (Ed25519) or 64 (P-256).
fn key_registered(home: &Path) -> bool {
    let path = match ROOT_ANCHOR {
        Some(anchored) if root_owned(Path::new(anchored)) => Path::new(anchored).to_path_buf(),
        Some(_) => return false,
        None => home.join("person-key.pub"),
    };
    let Ok(text) = std::fs::read_to_string(path) else { return false };
    matches!(decoded_length(text.trim()), Some(32 | 64))
}

fn root_owned(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let closed = |p: &Path, dir: bool| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() == dir && !m.file_type().is_symlink() && m.uid() == 0 && m.mode() & 0o022 == 0);
        closed(path, false) && path.parent().is_some_and(|p| closed(p, true))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        false
    }
}

fn decoded_length(base64: &str) -> Option<usize> {
    let body = base64.trim_end_matches('=');
    body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/').then_some(body.len() * 3 / 4)
}

pub fn verdict(facts: &Facts<'_>) -> Verdict {
    // An agent credential, or no interface mark at all, is not the person.
    if facts.agent_credential || facts.origin_mark != Some("interface") {
        return Verdict::NotThePerson;
    }
    // Behind the root anchor a cookie proves nothing: the phone signs.
    if ROOT_ANCHOR.is_none() && facts.paired_owner_device {
        return Verdict::Person;
    }
    if facts.passkey_header {
        return Verdict::Unverifiable;
    }
    if !key_registered(facts.home) {
        return if ROOT_ANCHOR.is_some() || facts.signature_required { Verdict::NotThePerson } else { Verdict::Person };
    }
    if facts.signature_header { Verdict::Unverifiable } else { Verdict::NotThePerson }
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn an_agent_is_never_the_person_and_a_key_ends_the_open_door() {
        let home = std::env::temp_dir().join(format!("prefs-person-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let facts = |mark: Option<&'static str>, credential| Facts {
            origin_mark: mark,
            agent_credential: credential,
            paired_owner_device: false,
            passkey_header: false,
            signature_header: false,
            signature_required: false,
            home: &home,
        };
        assert_eq!(verdict(&facts(Some("interface"), false)), Verdict::Person);
        assert_eq!(verdict(&facts(Some("interface"), true)), Verdict::NotThePerson);
        assert_eq!(verdict(&facts(None, false)), Verdict::NotThePerson);
        assert_eq!(verdict(&Facts { signature_required: true, ..facts(Some("interface"), false) }), Verdict::NotThePerson);
        std::fs::write(home.join("person-key.pub"), format!("{}=\n", "A".repeat(43))).unwrap();
        assert_eq!(verdict(&facts(Some("interface"), false)), Verdict::NotThePerson);
        assert_eq!(verdict(&Facts { signature_header: true, ..facts(Some("interface"), false) }), Verdict::Unverifiable);
        std::fs::remove_dir_all(home).unwrap();
    }
}
