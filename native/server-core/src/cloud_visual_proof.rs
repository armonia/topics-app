//! `server/services/cloud-visual-proof.ts`: the pictures of a cloud delivery,
//! how the session sends them back, and what happens when a card that asked for
//! them returns without.
//!
//! The session cannot write to the board, so the pictures travel on the delivery
//! branch: added under [`PROOF_DIR`] in a commit, removed in the next one. The
//! origin reads them from the branch's history.

use serde_json::Value;

pub const PROOF_DIR: &str = ".topics-proof";

/// What a cloud session is told when its card asks for pictures.
pub fn proof_instructions() -> String {
    format!(
        "Questa card chiede una prova per immagini, e le immagini arrivano sulla card SOLO dal ramo: fai gli scatti (qui hai un browser), salvali in `{PROOF_DIR}/` (png, jpg o webp), committali con `git add -f {PROOF_DIR}`, poi toglili in un commit successivo (`git rm -r {PROOF_DIR}`) e fai push di entrambi: la board li legge dalla storia del ramo. Una consegna senza immagini non entra in review." // allow-italian: prompt text the cloud agent reads
    )
}

/// The first words of the note a delivery without pictures leaves: it is also how those rounds are counted.
pub const NO_PICTURES_NOTE: &str = "Consegna dal cloud non entrata in review: mancano le immagini"; // allow-italian: board comment text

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

/// How long the cloud stays skipped for a card that came back twice without pictures.
pub const NO_PICTURES_SKIP_MS: i64 = 7 * 24 * 60 * 60_000;

fn is_picture(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".webm", ".mp4", ".mov"].iter().any(|end| lower.ends_with(end))
}

/// Whether a picture came back from a run: an attachment mirrored from the node,
/// never one a person added as a reference. `comments` are the card's, as JSON.
pub fn returned_pictures(comments: &[Value]) -> bool {
    comments.iter().any(|c| {
        c["messageId"].as_str().is_some_and(|id| !id.is_empty())
            && c["media"].as_array().is_some_and(|m| m.iter().any(|path| path.as_str().is_some_and(is_picture)))
    })
}

/// Rounds without pictures since a person last spoke: a person's word gives the
/// card its rounds again.
pub fn pictureless_rounds(comments: &[Value], is_person_word: impl Fn(&Value) -> bool) -> usize {
    comments
        .iter()
        .rev()
        .take_while(|c| !is_person_word(c))
        .filter(|c| c["author"] == "system" && c["content"].as_str().is_some_and(|t| t.starts_with(NO_PICTURES_NOTE)))
        .count()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_picture_counts_only_when_it_came_back_with_a_run() {
        let mirrored = json!({ "messageId": "c1", "media": ["/media/x/before.PNG"] });
        assert!(returned_pictures(std::slice::from_ref(&mirrored)));
        assert!(!returned_pictures(&[json!({ "media": ["/media/reference.png"] })]));
        assert!(!returned_pictures(&[json!({ "messageId": "c1", "media": ["/media/log.txt"] })]));
    }

    #[test]
    fn rounds_without_pictures_are_counted_back_to_the_last_word_of_a_person() {
        let note = json!({ "author": "system", "content": format!("{NO_PICTURES_NOTE}.") });
        let person = json!({ "author": "user", "content": "riprova" }); // allow-italian: card thread text
        let said = |c: &Value| c["author"] == "user";
        assert_eq!(pictureless_rounds(&[note.clone(), note.clone()], said), 2);
        assert_eq!(pictureless_rounds(&[note.clone(), person, note.clone()], said), 1);
        assert_eq!(pictureless_rounds(&[], said), 0);
    }
}
