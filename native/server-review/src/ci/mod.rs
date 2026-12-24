//! The CI side of a delivery: evidence, waits, the watch of main and the phase
//! that measures accepted work.

pub mod api;
mod draft;
mod etag;
mod evidence;
mod fail_log;
mod fault;
mod gate;
mod github;
mod js;
mod port;
mod rollup;
mod rows;
mod spawn;
mod supersede;
mod wait;
mod zero_job;
