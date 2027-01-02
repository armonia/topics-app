//! The rules of `shared/*`: no database, no clock of their own.
//!
//! One module per TypeScript file. `comment_author`, `claude_model_id` and
//! `free_models` are shared base files no card owns, absorbed here because the
//! rules below need them.

pub mod agent_card_contract;
pub mod ask_alone;
pub mod board;
pub mod board_base;
pub mod board_contract;
pub mod board_feed;
pub mod board_parking;
pub mod board_questions;
mod board_text;
pub mod browser_keyboard_field;
pub mod card_live_weight;
pub mod claude_model_id;
pub mod comment_author;
pub mod free_models;
pub mod js_text;
pub mod person_wait;
pub mod plan_forecast;
pub mod task_attempt;
pub mod task_coding_models;
pub mod task_comment_ack;
pub mod task_comment_service;
pub mod task_countdown;
pub mod task_labels;
pub mod task_session_peek;
pub mod task_similarity;
pub mod task_slug;
pub mod task_tool;
pub mod work_measure;
