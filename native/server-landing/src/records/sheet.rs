//! `delivery-sheet.ts`: the picture the server draws for a card in review with no
//! evidence. It says openly that it is drawn, and real evidence replaces it.

use std::path::{Path, PathBuf};

use super::text::{js_trim, js_words, one_line, utf16_len, utf16_prefix};

/// `DELIVERY_SHEET_DIR` of `shared/media-kind.ts`.
const SHEET_DIR: &str = "task-sheets";

/// The file of the sheet of a card, inside `media_dir`.
pub fn delivery_sheet_path(media_dir: &str, task: &str) -> String {
    format!("{}/{SHEET_DIR}/{task}.svg", media_dir.trim_end_matches('/'))
}

#[derive(Clone, Debug, Default)]
pub struct DeliverySheetData {
    pub task_id: String,
    pub title: String,
    pub branch: Option<String>,
    /// Proof of a delivery even when its diffstat was not measured.
    pub commit: Option<String>,
    pub files_changed: Option<i64>,
    pub subtasks_done: i64,
    pub subtasks_total: i64,
    /// Three at most are drawn.
    pub labels: Vec<String>,
    /// What was done, in the words of who did it, already out of its question fence
    /// (`questionToProse`). The body of the sheet: a diffstat answers no question.
    pub summary: Option<String>,
    /// Changed and never committed. `None` = nobody could count, not zero.
    pub uncommitted_files: Option<i64>,
    /// The thread holds a delivery summary written in the current turn. Not the same as
    /// `summary`, which may be the machine's own note about a turn that died.
    pub has_delivery_summary: bool,
}

/// The width; the rest of the frame is written out in `sheet.svg`.
const W: i64 = 1200;
const TITLE_Y: i64 = 216;
const TITLE_STEP: i64 = 60;
const RULE_Y: i64 = 388;
const NUM_Y: i64 = 484;
const KEY_Y: i64 = 534;
const BRANCH_Y: i64 = 584;
const CHIP_Y: i64 = 616;

/// The five characters that break XML text and attributes.
fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// At most `max_lines` lines of about `per_line` characters, cut on words; what
/// does not fit shows as an ellipsis.
pub fn wrap_text(text: &str, per_line: usize, max_lines: usize) -> Vec<String> {
    let words: Vec<&str> = js_words(text).collect();
    if words.is_empty() || per_line < 2 || max_lines < 1 {
        return vec![];
    }
    let cut = |text: &str| format!("{}…", utf16_prefix(text, per_line - 1));
    let mut lines: Vec<String> = vec![];
    let mut current = String::new();
    let mut left = words.iter().peekable();
    while lines.len() < max_lines {
        let Some(word) = left.peek() else { break };
        let word = if utf16_len(word) > per_line { cut(word) } else { word.to_string() };
        let next = if current.is_empty() { word } else { format!("{current} {word}") };
        if utf16_len(&next) <= per_line {
            current = next;
            left.next();
        } else {
            lines.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() && lines.len() < max_lines {
        lines.push(std::mem::take(&mut current));
    }
    if left.peek().is_some() || !current.is_empty() {
        if let Some(last) = lines.last_mut().filter(|l| !l.ends_with('…')) {
            *last = if utf16_len(last) + 1 > per_line { cut(last) } else { format!("{last}…") };
        }
    }
    lines
}

/// The SVG, always a valid one: with no data at all it says so.
pub fn render_delivery_sheet(data: &DeliverySheetData) -> String {
    let lines = |lines: Vec<String>, y: i64, step: i64, class: &str| {
        let drawn = lines.iter().zip(0i64..).map(|(line, i)| format!(r#"<text x="72" y="{}" class="{class}">{}</text>"#, y + i * step, escape(line)));
        drawn.collect::<Vec<_>>().join("\n    ")
    };
    let title = if data.title.is_empty() { "(senza titolo)" } else { &data.title }; // allow-italian: text of the sheet
    let title = lines(wrap_text(title, 34, 3), TITLE_Y, TITLE_STEP, "t");

    let prose = one_line(data.summary.as_deref().unwrap_or(""));
    let prose = js_trim(&prose);
    let body = if prose.is_empty() {
        let (y, key) = (NUM_Y - 22, KEY_Y);
        format!(
            r#"
    <text x="72" y="{y}" class="b">Nessun riassunto della consegna.</text>
    <text x="72" y="{key}" class="k">Il turno e' finito prima che l'agente commentasse.</text>"# // allow-italian: text of the sheet
        )
    } else {
        lines(wrap_text(prose, 62, 3), NUM_Y - 22, 44, "b")
    };

    // Work never committed and no work at all are opposite decisions: two sentences.
    let has_branch = data.branch.as_deref().is_some_and(|b| !b.is_empty());
    let has_commit = data.commit.as_deref().is_some_and(|c| !c.is_empty());
    let handed_over = has_branch && (data.files_changed.unwrap_or(0) > 0 || has_commit);
    // A third case shares the zero: a job with no code to write. It needs all three
    // facts measured, because an unknown count is not a clean one.
    let nothing_to_merge = data.has_delivery_summary && data.files_changed == Some(0) && data.uncommitted_files == Some(0);
    let state = match data.uncommitted_files {
        Some(dirty) if !handed_over && dirty > 0 => format!("Nel worktree ci sono {dirty} file modificati mai committati: il lavoro c'e', non e' consegnato."), // allow-italian: text of the sheet
        _ if has_branch && !handed_over && nothing_to_merge => "Nessun commit sul ramo: non c'e' niente da unire.".into(), // allow-italian: text of the sheet
        _ if has_branch && !handed_over => "Il ramo non porta ancora nessun commit: il lavoro non e' consegnato.".into(), // allow-italian: text of the sheet
        _ => String::new(),
    };
    let state = if state.is_empty() { state } else { format!(r#"<text x="72" y="{BRANCH_Y}" class="k">{state}</text>"#) };

    let steps = if data.subtasks_total > 0 {
        format!(r#"<text x="{}" y="{BRANCH_Y}" class="k" text-anchor="end">Passi chiusi: {} di {}</text>"#, W - 72, data.subtasks_done, data.subtasks_total) // allow-italian: text of the sheet
    } else {
        String::new()
    };
    let chips = data.labels.iter().filter(|l| !l.is_empty()).take(3).zip(0i64..).map(|(label, i)| {
        let label = utf16_prefix(label, 14);
        let x = 72 + i * 200;
        let (y, width) = (CHIP_Y - 30, 40 + utf16_len(&label) * 14);
        format!(r#"<rect x="{x}" y="{y}" width="{width}" height="42" rx="21" class="chip"/><text x="{}" y="{CHIP_Y}" class="chiptext">{}</text>"#, x + 20, escape(&label))
    });
    let chips = chips.collect::<Vec<_>>().join("\n    ");

    let id = escape(&utf16_prefix(&data.task_id, 8));
    // A format string that comes from a macro cannot capture variables by name.
    format!(include_str!("sheet.svg"), id = id, title = title, RULE_Y = RULE_Y, body = body, state = state, chips = chips, steps = steps)
}

/// Writes the sheet under `<data>/media/`, the only place it can be served from.
/// `None` when it could not: a missing sheet never fails a delivery.
pub fn write_sheet(app_data_dir: &Path, task: &str, svg: &str) -> Option<PathBuf> {
    let path = PathBuf::from(delivery_sheet_path(app_data_dir.join("media").to_str()?, task));
    std::fs::create_dir_all(path.parent()?).ok()?;
    std::fs::write(&path, svg).ok()?;
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_of_the_card_is_never_read_as_a_template() {
        let svg = render_delivery_sheet(&DeliverySheetData { task_id: "{title}".into(), title: "{body} <b> & {chips}".into(), summary: Some("{title}".into()), ..Default::default() });
        assert!(svg.contains("{body} &lt;b&gt; &amp; {chips}</text>"), "{svg}");
        assert!(svg.starts_with("<svg") && svg.ends_with("</svg>\n"));
    }

    #[test]
    fn a_long_text_ends_with_an_ellipsis() {
        assert_eq!(wrap_text("one two three four", 7, 2), ["one two", "three…"]);
        assert_eq!(wrap_text("abcdefghij", 5, 1), ["abcd…"]);
        assert!(wrap_text("  ", 5, 1).is_empty());
    }

    /// A job with no code to write is not a delivery that is missing; a count nobody
    /// could take, or a turn that wrote no summary, still is.
    #[test]
    fn a_recorded_commit_is_never_drawn_as_no_commit() {
        let svg = render_delivery_sheet(&DeliverySheetData { branch: Some("topics/work".into()), commit: Some("d8b7450c".into()), ..Default::default() });
        assert!(!svg.contains("nessun commit")); // allow-italian: text of the sheet
    }

    #[test]
    fn a_delivered_turn_with_nothing_to_merge_says_so() {
        let on = |files_changed, uncommitted_files, has_delivery_summary| {
            render_delivery_sheet(&DeliverySheetData { branch: Some("topics/work".into()), files_changed, uncommitted_files, has_delivery_summary, ..Default::default() })
        };
        let (nothing, missing) = ("non c'e' niente da unire", "Il ramo non porta ancora nessun commit"); // allow-italian: text of the sheet
        assert!(on(Some(0), Some(0), true).contains(nothing));
        for svg in [on(Some(0), Some(0), false), on(None, Some(0), true), on(Some(0), None, true)] {
            assert!(svg.contains(missing) && !svg.contains(nothing));
        }
        assert!(on(Some(0), Some(2), true).contains("2 file modificati"));
    }
}
