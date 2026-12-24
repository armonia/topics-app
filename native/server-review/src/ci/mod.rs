//! The CI side of a delivery: evidence, waits, the watch of main and the phase
//! that measures accepted work.

mod after;
pub mod api;
mod draft;
mod etag;
mod evidence;
mod fail_log;
mod fault;
mod gate;
mod github;
mod integration_queue;
#[cfg(test)]
mod integration_queue_tests;
mod js;
mod main_ci;
mod phase;
mod pictures;
mod port;
mod pr_checks;
mod pr_waits;
mod quarantine;
mod related_specs;
mod rerun_ask;
mod rollup;
mod rows;
mod spawn;
mod supersede;
mod temp;
mod wait;
mod zero_job;
