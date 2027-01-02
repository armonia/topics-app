//! The file tools of the native runtime (`read_file`, `write_file`,
//! `edit_file`), `todo_write`, and the permission gate in front of them. Port
//! of the matching arms of `executeTool` (`tools.ts`) and of `decide`
//! (`permissions.ts`). Messages are byte for byte those of `tools.ts`: the model
//! reads them, and the contract compares them.
//!
//! Elsewhere: `bash` (`bash.rs`), `grep` and `glob` (`search.rs`), `web_fetch`
//! (`web.rs`); the Topics tools and `skill` go through the server (`mcp.rs`);
//! an image read hands its bytes to `images.rs`; the extra write roots of
//! `native-write-roots.json` are read by `write_roots.rs`.

use serde_json::Value;
use std::path::{Component, Path, PathBuf};

const MAX_READ_CHARS: usize = 120_000;
/// Head and tail kept of a result that enters the history (`compaction.ts`).
const RESULT_HEAD_CHARS: usize = 40_000;
const RESULT_TAIL_CHARS: usize = 8_000;

pub struct ToolOut {
    pub content: String,
    pub is_error: bool,
    /// Images the tool surfaced; they are made safe and attached when the result goes to the model.
    pub images: Vec<crate::images::RawImage>,
    /// Tools this result loads (`tool_search`): sent as `tool_reference` blocks instead of the text.
    pub references: Vec<String>,
}

impl ToolOut {
    pub fn new(content: String, is_error: bool) -> Self {
        Self { content, is_error, images: Vec::new(), references: Vec::new() }
    }
}

fn ok(content: String) -> ToolOut {
    ToolOut::new(content, false)
}

fn err(content: impl Into<String>) -> ToolOut {
    ToolOut::new(content.into(), true)
}

/// The tools `ask` mode lets through (`READ_ONLY` of `permissions.ts`, those this host runs).
const READ_ONLY: &[&str] = &["read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search"];

/// The verdict of `decide` for the tools this host runs: `ask` mode lets a read through and refuses the rest.
pub fn denied_by_autonomy(tool: &str, autonomy: &str) -> Option<&'static str> {
    if READ_ONLY.contains(&tool) || autonomy != "ask" {
        return None;
    }
    Some("Questa conversazione è in modalità «chiedi prima»: puoi leggere e cercare, ma non modificare né eseguire. Descrivi cosa faresti e lascia decidere all'utente.")
}

/// `path.resolve`: lexical, no symlinks, `..` folds.
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `expandHome`: trims, expands a leading `~` or `~/`.
fn expand_home(input: &str, home: &Path) -> String {
    let t = input.trim();
    if t == "~" {
        return home.to_string_lossy().into_owned();
    }
    if let Some(rest) = t.strip_prefix("~/") {
        return format!("{}/{rest}", home.to_string_lossy());
    }
    t.to_string()
}

fn absolute(p: &str, workspace: &Path) -> PathBuf {
    let path = Path::new(p);
    normalize(&if path.is_absolute() { path.to_path_buf() } else { workspace.join(path) })
}

fn outside_error(p: &str) -> String {
    format!("percorso fuori dalla workspace: {p}")
}

fn protected_error(p: &str) -> String {
    format!("a protected folder of Topics, not opened: {p}")
}

/// For a file about to be opened, links followed (`requireNotTopicsSecret`).
fn is_protected(p: &Path) -> bool {
    crate::search::names_topics_folder(p) || crate::search::reaches_topics_folder(p)
}

/// `safePath` for the other tools of the host (bash's `cwd`).
pub fn resolve_in_workspace(workspace: &Path, p: &str) -> Result<PathBuf, String> {
    safe_path(workspace, p)
}

/// A path as the tools resolve it: absolute as is, else under the workspace, folded lexically.
pub fn absolute_in(workspace: &Path, p: &str) -> PathBuf {
    absolute(p, workspace)
}

pub fn normalized(p: &Path) -> PathBuf {
    normalize(p)
}

fn safe_path(workspace: &Path, p: &str) -> Result<PathBuf, String> {
    let abs = absolute(p, workspace);
    if !abs.starts_with(normalize(workspace)) {
        Err(outside_error(p))
    } else if crate::search::names_topics_folder(&abs) {
        Err(protected_error(p))
    } else {
        Ok(abs)
    }
}

fn scratch_roots() -> Vec<PathBuf> {
    // Windows has no /tmp and rarely a TMPDIR: its scratch dir is TMP or TEMP, which `temp_dir` reads.
    if cfg!(windows) {
        return vec![normalize(&std::env::temp_dir())];
    }
    let tmp = std::env::var_os("TMPDIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"));
    vec![normalize(&tmp), PathBuf::from("/tmp")]
}

/// `safeWritePath`: the workspace, the OS scratch dir, and the roots `native-write-roots.json` declares for this workspace.
fn safe_write_path(workspace: &Path, raw: &str, home: &Path, roots_file: Option<&str>) -> Result<PathBuf, String> {
    let expanded = expand_home(raw, home);
    if is_protected(&absolute(&expanded, workspace)) {
        return Err(protected_error(raw));
    }
    safe_path(workspace, &expanded).or_else(|e| {
        let abs = absolute(&expanded, workspace);
        if scratch_roots().iter().any(|r| abs.starts_with(r)) {
            return Ok(abs);
        }
        let ws = normalize(workspace).to_string_lossy().into_owned();
        let roots = crate::write_roots::load(roots_file, &ws, home);
        if crate::write_roots::inside_any(&abs.to_string_lossy(), &roots) {
            Ok(abs)
        } else {
            Err(e)
        }
    })
}

/// Number of UTF-16 units, what JavaScript calls a string's length.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

fn string_arg(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn read_file(input: &Value, workspace: &Path, home: &Path) -> ToolOut {
    let shown = string_arg(&input["path"]);
    let expanded = expand_home(&shown, home);
    let (path, outside) = match safe_path(workspace, &expanded) {
        Ok(p) => (p, false),
        Err(e) => {
            // Outside the workspace only a raster image is readable, and only as an image.
            let abs = absolute(&expanded, workspace);
            let named_raster = ["png", "jpg", "jpeg", "gif", "webp"].iter().any(|x| abs.extension().is_some_and(|e| e.eq_ignore_ascii_case(x)));
            if !abs.exists() {
                if named_raster {
                    return err(format!("file non trovato: {}", abs.display()));
                }
                return err(e);
            }
            if abs.is_file() && std::fs::read(&abs).is_ok_and(|b| crate::images::shape_of(&b).is_some_and(|s| s.format.is_some())) {
                (abs, true)
            } else {
                return err(e);
            }
        }
    };
    let Ok(meta) = std::fs::metadata(&path) else { return err(format!("file non trovato: {}", if outside { path.display().to_string() } else { shown.clone() })) };
    if is_protected(&path) {
        return err(protected_error(&shown));
    }
    if meta.is_dir() {
        return err(format!("{shown} è una directory, non un file"));
    }
    let Ok(bytes) = std::fs::read(&path) else { return err(format!("file non trovato: {shown}")) };
    // The format comes from the bytes, never from the extension.
    if let Some(shape) = crate::images::shape_of(&bytes).filter(|s| s.format.is_some()) {
        let mut out = ToolOut::new(crate::images::caption(&shown, &shape), false);
        out.images.push(crate::images::RawImage { label: shown.clone(), bytes });
        return out;
    }
    if outside {
        return err(outside_error(&shown));
    }
    let raw = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = raw.split('\n').collect();
    let offset = number(&input["offset"]);
    let start = (if offset.is_nan() || offset == 0.0 { 1.0 } else { offset } - 1.0).max(0.0) as usize;
    let limit = number(&input["limit"]);
    let end = if limit.is_nan() || limit == 0.0 { lines.len() } else { start.saturating_add(limit.max(0.0) as usize) };
    let slice: Vec<&str> = lines.iter().skip(start).take(end.saturating_sub(start)).copied().collect();
    if js_len(&slice.join("\n")) > MAX_READ_CHARS {
        return err(format!("file troppo grande: usa offset/limit ({} byte)", meta.len()));
    }
    let numbered = slice.iter().enumerate().map(|(i, l)| format!("{:>6}\t{l}", start + i + 1)).collect::<Vec<_>>().join("\n");
    ok(if numbered.is_empty() { "(file vuoto)".into() } else { numbered })
}

fn write_file(input: &Value, workspace: &Path, home: &Path, roots_file: Option<&str>) -> ToolOut {
    let shown = string_arg(&input["path"]);
    let p = match safe_write_path(workspace, &shown, home, roots_file) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    let content = string_arg(&input["content"]);
    if let Some(dir) = p.parent() {
        if let Err(e) = std::fs::create_dir_all(dir) {
            return err(e.to_string());
        }
    }
    // The first word of the answer proves whether the file was new: "delete forever" removes only those.
    let said = if p.symlink_metadata().is_ok() { "scritto" } else { "creato" }; // allow-italian: text the model reads
    match std::fs::write(&p, &content) {
        Ok(()) => ok(format!("{said} {shown} ({} byte)", js_len(&content))),
        Err(e) => err(e.to_string()),
    }
}

fn edit_file(input: &Value, workspace: &Path, home: &Path, roots_file: Option<&str>) -> ToolOut {
    let shown = string_arg(&input["path"]);
    let p = match safe_write_path(workspace, &shown, home, roots_file) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !p.exists() {
        return err(format!("file non trovato: {shown}"));
    }
    let raw = match std::fs::read(&p) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) => return err(e.to_string()),
    };
    let old = string_arg(&input["old"]);
    if old.is_empty() {
        return err("`old` non può essere vuoto");
    }
    match raw.matches(old.as_str()).count() {
        0 => err(format!("`old` non trovato in {shown}")),
        1 => match std::fs::write(&p, raw.replacen(old.as_str(), &string_arg(&input["new"]), 1)) {
            Ok(()) => ok(format!("modificato {shown}")),
            Err(e) => err(e.to_string()),
        },
        n => err(format!("`old` compare {n} volte in {shown}: aggiungi contesto per renderlo unico")),
    }
}

/// `String.prototype.trim`: Unicode white space and line ends, plus the BOM, but not U+0085.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// The plan is the result: nothing is written or run. The list reaches the
/// transcript as the call's input, where the client renders it; this only
/// refuses a shape that would render as an empty card and answers a tally.
fn todo_write(input: &Value) -> ToolOut {
    let raw = match input["todos"].as_array() {
        Some(list) if !list.is_empty() => list,
        _ => return err("`todos` must be a non-empty array of {content, status}"),
    };
    let mut statuses: Vec<String> = Vec::with_capacity(raw.len());
    for t in raw {
        let content = string_arg(&t["content"]);
        let content = js_trim(&content);
        let status = string_arg(&t["status"]);
        if content.is_empty() {
            return err("every todo needs a non-empty `content`");
        }
        if !["pending", "in_progress", "completed"].contains(&status.as_str()) {
            return err(format!("unknown status \"{status}\" for \"{content}\": use pending, in_progress or completed"));
        }
        statuses.push(status);
    }
    let n = |s: &str| statuses.iter().filter(|x| x.as_str() == s).count();
    let running = n("in_progress");
    // More than one step in progress is said, not refused: the point is focus, not validity.
    let note = if running > 1 { format!(" ({running} at once: keep one)") } else { String::new() };
    ok(format!("plan updated: {} done, {running} in progress{note}, {} pending, {} total", n("completed"), n("pending"), statuses.len()))
}

/// Runs one tool. Errors come back as results, never as a failure of the turn.
/// `roots_file` is the server's `native-write-roots.json` (`guards.writeRootsFile` of the spec).
pub fn execute(name: &str, input: &Value, workspace: &Path, home: &Path, roots_file: Option<&str>) -> ToolOut {
    match name {
        "read_file" => read_file(input, workspace, home),
        "write_file" => write_file(input, workspace, home, roots_file),
        "edit_file" => edit_file(input, workspace, home, roots_file),
        "todo_write" => todo_write(input),
        other => err(format!("tool sconosciuto: {other}")),
    }
}

/// `clipToolResult`: head and tail with a notice of what fell out between them.
pub fn clip_result(text: &str) -> String {
    let total = text.chars().count();
    if total <= RESULT_HEAD_CHARS + RESULT_TAIL_CHARS {
        return text.to_string();
    }
    let cut = total - RESULT_HEAD_CHARS - RESULT_TAIL_CHARS;
    let head: String = text.chars().take(RESULT_HEAD_CHARS).collect();
    let tail: String = text.chars().skip(total - RESULT_TAIL_CHARS).collect();
    format!("{head}\n\n[... {cut} chars omitted: read a slice with offset/limit or max_chars ...]\n\n{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ws() -> (tempdir::Dir, PathBuf) {
        let d = tempdir::Dir::new();
        let p = d.0.clone();
        (d, p)
    }

    /// A scratch directory that removes itself (no dev-dependency for four lines).
    mod tempdir {
        use std::path::PathBuf;
        pub struct Dir(pub PathBuf);
        impl Dir {
            pub fn new() -> Self {
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let p = std::env::temp_dir().join(format!("turn-host-tools-{}-{n}", std::process::id()));
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    #[test]
    fn write_then_read_numbers_the_lines() {
        let (_d, w) = ws();
        let out = execute("write_file", &json!({"path":"a/b.txt","content":"one\ntwo\n"}), &w, &w, None);
        assert_eq!(out.content, "creato a/b.txt (8 byte)");
        let r = execute("read_file", &json!({"path":"a/b.txt","offset":2,"limit":1}), &w, &w, None);
        assert_eq!(r.content, "     2\ttwo");
    }

    #[test]
    fn the_byte_count_is_javascript_length() {
        let (_d, w) = ws();
        // "è" is one UTF-16 unit, "😀" two.
        assert_eq!(execute("write_file", &json!({"path":"u.txt","content":"è😀"}), &w, &w, None).content, "creato u.txt (3 byte)");
    }

    #[test]
    fn a_path_that_climbs_out_is_refused_lexically() {
        let (_d, w) = ws();
        let r = execute("read_file", &json!({"path":"../../etc/hostname"}), &w, &w, None);
        assert!(r.is_error);
        assert_eq!(r.content, "percorso fuori dalla workspace: ../../etc/hostname");
        assert!(execute("write_file", &json!({"path":"/etc/nope","content":"x"}), &w, &w, None).is_error);
    }

    #[test]
    fn the_os_scratch_directory_is_always_writable() {
        let (_d, w) = ws();
        let target = std::env::temp_dir().join(format!("turn-host-scratch-{}.txt", std::process::id()));
        let r = execute("write_file", &json!({"path": target.to_string_lossy(), "content":"x"}), &w, &w, None);
        assert!(!r.is_error, "{}", r.content);
        let _ = std::fs::remove_file(target);
    }

    #[test]
    fn edit_demands_exactly_one_match() {
        let (_d, w) = ws();
        std::fs::write(w.join("e.txt"), "a b a").unwrap();
        assert_eq!(execute("edit_file", &json!({"path":"e.txt","old":"a","new":"X"}), &w, &w, None).content, "`old` compare 2 volte in e.txt: aggiungi contesto per renderlo unico");
        assert_eq!(execute("edit_file", &json!({"path":"e.txt","old":"zz","new":"X"}), &w, &w, None).content, "`old` non trovato in e.txt");
        assert_eq!(execute("edit_file", &json!({"path":"e.txt","old":"b","new":"$&"}), &w, &w, None).content, "modificato e.txt");
        assert_eq!(std::fs::read_to_string(w.join("e.txt")).unwrap(), "a $& a");
        assert_eq!(execute("edit_file", &json!({"path":"nope.txt","old":"b","new":"c"}), &w, &w, None).content, "file non trovato: nope.txt");
        assert_eq!(execute("edit_file", &json!({"path":"e.txt","old":"","new":"c"}), &w, &w, None).content, "`old` non può essere vuoto");
    }

    #[test]
    fn an_empty_file_reads_as_one_empty_line_and_a_far_offset_as_empty() {
        let (_d, w) = ws();
        std::fs::write(w.join("z.txt"), "").unwrap();
        assert_eq!(execute("read_file", &json!({"path":"z.txt"}), &w, &w, None).content, "     1\t");
        assert_eq!(execute("read_file", &json!({"path":"z.txt","offset":9}), &w, &w, None).content, "(file vuoto)");
        assert!(execute("read_file", &json!({"path":"."}), &w, &w, None).content.ends_with("è una directory, non un file"));
    }

    #[test]
    fn ask_mode_lets_a_read_through_only() {
        assert!(denied_by_autonomy("read_file", "ask").is_none());
        assert!(denied_by_autonomy("write_file", "ask").unwrap().contains("chiedi prima"));
        assert!(denied_by_autonomy("write_file", "auto-apply").is_none());
        assert!(denied_by_autonomy("edit_file", "yolo").is_none());
    }

    /// @covers CHAT-NTOOL-01
    #[test]
    fn todo_write_tallies_the_plan_and_refuses_an_empty_card() {
        let (_d, w) = ws();
        let run = |input: Value| execute("todo_write", &input, &w, &w, None);
        let plan = json!({"todos":[{"content":" a ","status":"completed"},{"content":"b","status":"in_progress"},{"content":"c","status":"in_progress"},{"content":"d","status":"pending"}]});
        assert_eq!(run(plan).content, "plan updated: 1 done, 2 in progress (2 at once: keep one), 1 pending, 4 total");
        assert_eq!(run(json!({"todos":[]})).content, "`todos` must be a non-empty array of {content, status}");
        assert!(run(json!({})).is_error);
        assert_eq!(run(json!({"todos":[{"content":"\u{feff} ","status":"pending"}]})).content, "every todo needs a non-empty `content`");
        assert_eq!(run(json!({"todos":[{"content":"x","status":"done"}]})).content, "unknown status \"done\" for \"x\": use pending, in_progress or completed");
        assert!(denied_by_autonomy("todo_write", "ask").is_none());
    }

    #[test]
    fn a_long_result_keeps_head_and_tail() {
        let s = "x".repeat(60_000);
        let c = clip_result(&s);
        assert!(c.contains("[... 12000 chars omitted"));
        assert_eq!(clip_result("short"), "short");
    }

    #[test]
    fn an_unknown_tool_is_an_error_result() {
        let (_d, w) = ws();
        assert_eq!(execute("nope", &json!({}), &w, &w, None).content, "tool sconosciuto: nope");
    }
}
