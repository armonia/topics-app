//! The pictures of a cloud delivery (`server/services/cloud-visual-proof.ts`):
//! the session has no way to write on the board, so they travel on the delivery
//! branch, added under [`PROOF_DIR`] in a commit and removed in the next one.

use serde_json::Value;

pub const PROOF_DIR: &str = ".topics-proof";

/// The first words of the note a delivery without pictures leaves: also how those rounds are counted.
pub const NO_PICTURES_NOTE: &str = "Consegna dal cloud non entrata in review: mancano le immagini"; // allow-italian: board comment text

/// How long the cloud stays skipped for a card that came back twice without pictures.
pub const NO_PICTURES_SKIP_MS: i64 = 7 * 24 * 60 * 60_000;

/// What a cloud session is told when its card asks for pictures.
pub fn proof_instructions() -> String {
    format!(
        "Questa card chiede una prova per immagini, e le immagini arrivano sulla card SOLO dal ramo: fai gli scatti (qui hai un browser), salvali in `{PROOF_DIR}/` (png, jpg o webp), committali con `git add -f {PROOF_DIR}`, poi toglili in un commit successivo (`git rm -r {PROOF_DIR}`) e fai push di entrambi: la board li legge dalla storia del ramo. Una consegna senza immagini non entra in review." // allow-italian: prompt text the cloud agent reads
    )
}

/// The reason the session reads before its second round.
pub fn no_pictures_message() -> String {
    format!("{NO_PICTURES_NOTE}.\n\n{}", proof_instructions())
}

/// The line on a card that leaves the cloud after a second round without pictures.
pub fn no_pictures_move_note(machine_name: &str) -> String {
    format!("{NO_PICTURES_NOTE} per la seconda volta da «{machine_name}»: la card torna in coda e passa a una macchina con browser.") // allow-italian: board comment text
}

pub fn no_pictures_park_reason() -> String {
    format!("{NO_PICTURES_NOTE} per la seconda volta, e nessuna macchina online ha un browser e quello che la card chiede; serve una persona.") // allow-italian: board comment text
}

fn is_picture(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| ["png", "jpg", "jpeg", "webp", "gif", "webm", "mp4", "mov"].iter().any(|e| ext.eq_ignore_ascii_case(e)))
}

/// Whether a picture came back from a run: an attachment mirrored from the node,
/// never one a person added as a reference.
pub fn returned_pictures(comments: &[Value]) -> bool {
    comments.iter().any(|c| {
        c["messageId"].as_str().is_some_and(|id| !id.is_empty())
            && c["media"].as_array().is_some_and(|m| m.iter().filter_map(Value::as_str).any(is_picture))
    })
}

/// Rounds without pictures since a person last spoke.
pub fn pictureless_rounds(comments: &[Value], is_person_word: &dyn Fn(&Value) -> bool) -> usize {
    comments
        .iter()
        .rev()
        .take_while(|c| !is_person_word(c))
        .filter(|c| c["author"] == "system" && c["content"].as_str().is_some_and(|t| t.starts_with(NO_PICTURES_NOTE)))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_picture_a_person_attached_is_not_one_that_came_back() {
        let run = json!({ "messageId": "m1", "media": ["/x/before.PNG"] });
        assert!(returned_pictures(&[run]));
        assert!(!returned_pictures(&[json!({ "media": ["/x/ref.png"] })]));
        assert!(!returned_pictures(&[json!({ "messageId": "m2", "media": ["/x/notes.txt"] })]));
    }

    #[test]
    fn a_person_word_gives_the_card_its_rounds_again() {
        let note = json!({ "author": "system", "content": no_pictures_message() });
        let person = json!({ "author": "user", "content": "try again" });
        let is_person = |c: &Value| c["author"] == "user";
        assert_eq!(pictureless_rounds(&[note.clone(), note.clone()], &is_person), 2);
        assert_eq!(pictureless_rounds(&[note.clone(), person, note], &is_person), 1);
    }
}
