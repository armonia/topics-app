//! What leaves the app: one command that carries a text, once (R21 to R24).
//! The wiring of `deliver/wiring.ts` is `send::Sender` + `owner_alert::OwnerAlert`
//! + `run_delivery::RunDelivery`, with `registry::recover_at_boot` run once.

pub mod adapter;
pub mod owner_alert;
pub mod registry;
pub mod run_delivery;
pub mod send;
pub mod settings;
