//! The words of a thread, answered with this crate's own rules to the ones
//! `server-shared` holds.

use topics_server_shared::ports::{BoardText, QuestionBlocks};

use crate::pure::{board, board_base, board_parking, board_questions};

pub struct BoardWords;

impl QuestionBlocks for BoardWords {
    fn parse_question_block(&self, text: &str) -> Option<(String, Vec<String>)> {
        board_questions::parse_question_block(text).map(|q| (q.question, q.options))
    }
}

impl BoardText for BoardWords {
    fn human_author(&self) -> &str {
        board_parking::HUMAN_AUTHOR
    }
    fn task_statuses(&self) -> Vec<String> {
        board::TASK_STATUSES.map(String::from).to_vec()
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        board_base::parse_status_event(content).map(|e| (e.from, e.to))
    }
    fn is_thread_speech(&self, kind: Option<&str>) -> bool {
        board_questions::is_thread_speech(kind)
    }
    fn question_asks_human(&self, options: &[String]) -> bool {
        board_questions::question_asks_human(Some(options))
    }
    fn normalize_action_label(&self, text: &str) -> String {
        board_parking::normalize_action_label(text)
    }
    fn land_action_label(&self) -> &str {
        board_parking::LAND_ACTION_LABEL
    }
    fn plan_revise_label(&self) -> &str {
        board_parking::PLAN_REVISE_LABEL
    }
}
