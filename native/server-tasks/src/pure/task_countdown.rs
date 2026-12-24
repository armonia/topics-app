//! `shared/task-countdown.ts`, the estimate the server computes. It lives in
//! `server-core`, where the sub-agent rows read it too.

pub use topics_server_core::estimate::{estimate_basis, estimate_plan, EstimateBasis, EstimatePlan, HISTORY_CAP, MIN_ESTIMATE_SAMPLES};
