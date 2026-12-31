//! What a session of Topics sends to the model, and how long Topics takes to
//! send it, without a model.
//!
//! A recording holds the SHAPE of a real session: how long each message was, how
//! many rounds the model made, how much each tool gave back. Never its text, so
//! nothing of a person can be in the repository. The real server runs on folders
//! of its own, a fake Anthropic endpoint plays the model's part from the
//! recording, and every request that reaches it is weighed.
//!
//! It says nothing about the quality of the answers: there is no model here.

pub mod arms;
pub mod history;
pub mod measure;
pub mod model;
pub mod recording;
pub mod server;
pub mod verdict;
