//! `shared/project-label.ts`: a card's project as a person reads it.

use std::collections::HashMap;

pub fn project_label(board_id: &str, name_by_board: &HashMap<String, String>) -> String {
    if let Some(name) = name_by_board.get(board_id) {
        return name.clone();
    }
    let cut = match board_id.rsplit_once('-') {
        Some((head, tail)) if (1..=6).contains(&tail.len()) && tail.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()) => head,
        _ => board_id,
    };
    if cut.is_empty() { board_id.to_string() } else { cut.to_string() }
}
