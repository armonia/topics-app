//! Area `security` of the slice: licence, secret custody, what goes out of the
//! machine, the person's keys, the connections registry and the model proxy.

pub mod access;
pub mod billing;
pub mod connections;
pub mod identities;
pub mod js;
pub mod license;
pub mod external_proxy;
pub mod model_proxy;
pub mod outbound_cli;
pub mod outbound_config;
pub mod outbound_staging;
pub mod outbound_summary;
pub mod passkey;
pub mod person_key;
pub mod ports;
pub mod public_profile;
pub mod revocation;
pub mod secrets;
pub mod services;
pub mod small;
pub mod upstream;
