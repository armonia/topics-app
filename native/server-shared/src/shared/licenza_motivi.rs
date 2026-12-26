//! `shared/licenza-motivi.ts`: why an installation is on the plan it is.

pub const MOTIVI_LICENZA: [&str; 7] = [
    "no_token",
    "no_verification_key",
    "malformed",
    "bad_signature",
    "other_installation",
    "expired",
    "valid",
];

/// `MotivoLicenza` is one of [`MOTIVI_LICENZA`].
pub type MotivoLicenza = &'static str;
