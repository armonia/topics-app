//! `shared/card-merge-note.ts`: where the work of an archived card went. A merge
//! writes the note on the card it absorbs, and the card tools read it back.

use std::sync::LazyLock;

use regex::Regex;

pub fn merged_into_note(survivor_short_id: &str, survivor_title: &str) -> String {
    format!("Fusa nella card {survivor_short_id}, «{survivor_title}».") // allow-italian: line shown on the board
}

static MERGED_INTO: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^Fusa nella card ([0-9a-f-]{8}), «((?s:.*))»\.$").ok() // allow-italian: the note above, read back
});

/// Kind and text of a comment.
pub type Note<'a> = (Option<&'a str>, Option<&'a str>);

/// Id and title of the card this one was merged into; the last note wins.
pub fn merged_into(comments: &[Note<'_>]) -> Option<(String, String)> {
    let pattern = MERGED_INTO.as_ref()?;
    comments
        .iter()
        .rev()
        .filter(|(kind, _)| *kind == Some("review-note"))
        .find_map(|(_, content)| {
            let hit = pattern.captures(content.unwrap_or(""))?;
            Some((
                hit.get(1)?.as_str().to_string(),
                hit.get(2)?.as_str().to_string(),
            ))
        })
}

/// One sentence that says a card is archived, and where it was merged.
pub fn archived_sentence(comments: &[Note<'_>]) -> String {
    match merged_into(comments) {
        Some((id, title)) => format!("archived, merged into card {id} «{title}»"),
        None => "archived".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_note_is_read_back() {
        let note = merged_into_note("0a1b2c3d", "two\nlines «quoted»");
        let other = merged_into_note("ffffffff", "later");
        assert_eq!(
            archived_sentence(&[
                (Some("review-note"), Some(&note)),
                (Some("comment"), Some(&other))
            ]),
            "archived, merged into card 0a1b2c3d «two\nlines «quoted»»"
        );
        assert_eq!(
            merged_into(&[
                (Some("review-note"), Some(&note)),
                (Some("review-note"), Some(&other))
            ])
            .map(|x| x.0),
            Some("ffffffff".into())
        );
        assert_eq!(archived_sentence(&[(None, Some(&note))]), "archived");
    }
}
