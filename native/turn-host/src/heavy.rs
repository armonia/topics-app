//! The machine-wide line of heavy commands (port of `lib/heavy-command.ts` and
//! of the client in `scripts/heavy-slot-client.ts`). A suite, a build or a type
//! check asks the server for a place before it starts (`POST
//! <server.baseUrl>/api/heavy-slot/acquire`, broker in `services/heavy-slot.ts`)
//! and gives it back when it ends. A light command never asks. A command that
//! stood in line says so in its result: how long, why, and how it ended.
//!
//! It fails open: no server, an odd answer or a wait past the ceiling, and the
//! command just runs. The place is tied to this process's pid, so the broker
//! frees it if the host dies first.

use crate::command_text::without_quoted_data;
use regex::RegexSet;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const DEFAULT_MAX_WAIT_MS: u64 = 10 * 60_000;
/// The route holds a "waiting" answer up to 15 s.
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(25);
const RELEASE_TIMEOUT: Duration = Duration::from_secs(3);

/// The patterns of `HEAVY`, with JavaScript's ASCII `\w` spelled out.
fn patterns() -> &'static RegexSet {
    static SET: OnceLock<RegexSet> = OnceLock::new();
    SET.get_or_init(|| {
        const END: &str = r"([\s;&|)`]|$)";
        RegexSet::new([
            r"playwright\s+test".to_string(),
            format!(r"(^|[^A-Za-z0-9_-])(vitest|jest){END}"),
            r"cypress\s+run".into(),
            r"(pnpm|npm|yarn|bun)\s+(run\s+)?(test|e2e|build|typecheck|type-check|lint|knip|check:deadcode(-prod)?)([:\s;&|)`]|$)".into(),
            r"(^|[\s;&|(])spec-flow\s".into(),
            r"pytest".into(),
            r"cargo(\s+\+\S+)?\s+(tauri\s+)?(test|nextest|build|check|clippy|run|bench|install)".into(),
            r"go\s+test".into(),
            format!(r"(^|[^A-Za-z0-9_-])(astro|vite|next|nuxt)\s+build{END}"),
            format!(r"(^|[^A-Za-z0-9_.-])(tsc|tsgo|eslint|knip|ffmpeg){END}"),
            r#"(^|[\s;&|('"])bun\s+test(\s|$|['"])"#.into(),
            r"chromium\.launch|playwright\s+(install|codegen)|(^|[\s;&|(])(chromium|chrome|google-chrome)(-browser)?\s+--headless".into(),
            r#"(^|[\s;&|('"])(colima|limactl|podman\s+machine)\s+start"#.into(),
            r#"(^|[^A-Za-z0-9_-])next\s+dev(\s|[;&|)`'"]|$)"#.into(),
        ])
        .expect("heavy command patterns")
    })
}

/// `isHeavyCommand`. A language server is not a check: `tsc --lsp` stays light.
/// A command only named in a quoted text is not run.
pub fn is_heavy(command: &str) -> bool {
    static LSP: OnceLock<regex::Regex> = OnceLock::new();
    let lsp = LSP.get_or_init(|| regex::Regex::new(r"(tsgo|tsc)\s+--lsp").expect("lsp pattern"));
    patterns().is_match(&lsp.replace_all(&without_quoted_data(command), ""))
}

/// `heavyLabel`: one line for the queue, 80 characters at most.
fn label(command: &str) -> String {
    command.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect()
}

/// `TOPICS_HEAVY_MAX_WAIT_MS`; 0 turns the line off.
fn max_wait() -> Duration {
    let set = std::env::var("TOPICS_HEAVY_MAX_WAIT_MS").ok().and_then(|v| v.trim().parse().ok());
    Duration::from_millis(set.unwrap_or(DEFAULT_MAX_WAIT_MS))
}

#[derive(Clone)]
struct Line {
    http: reqwest::Client,
    base: String,
}

impl Line {
    async fn post(&self, what: &str, body: Value, timeout: Duration) -> Option<Value> {
        let req = self.http.post(format!("{}/api/heavy-slot/{what}", self.base)).header("content-type", "application/json");
        let res = req.body(body.to_string()).timeout(timeout).send().await.ok()?.error_for_status().ok()?;
        serde_json::from_slice(&res.bytes().await.ok()?).ok()
    }
}

/// A place in the line, taken or waited for. Dropped, it is given back.
pub struct Place {
    line: Line,
    id: String,
}

impl Drop for Place {
    fn drop(&mut self) {
        let (line, id) = (self.line.clone(), std::mem::take(&mut self.id));
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { line.post("release", json!({"id": id}), RELEASE_TIMEOUT).await });
        }
    }
}

/// What standing in line gave: the place, and the line the command's result carries about the wait.
#[derive(Default)]
pub struct Queued {
    pub place: Option<Place>,
    pub note: Option<String>,
}

/// A wait shorter than this is not worth a line in the result.
const NOTE_FROM: Duration = Duration::from_secs(1);

/// `reason` is what the broker last said held the command; none means it never stood in line.
fn waited_note(waited: Duration, reason: Option<&str>, granted: bool) -> Option<String> {
    let reason = reason.filter(|_| waited >= NOTE_FROM)?;
    let end = if granted { "then got its place" } else { "gave up and ran without a place" };
    Some(format!("[heavy commands queue: waited {}s ({reason}), {end}]", waited.as_secs()))
}

/// Asks until the place is granted. No place = run anyway; a place half-taken is given back on the way out.
async fn stand(line: Line, label: String, max: Duration, abort: watch::Receiver<Option<String>>) -> Queued {
    let started = Instant::now();
    let mut place: Option<Place> = None;
    let mut reason: Option<String> = None;
    let granted = loop {
        let mut body = json!({"label": label, "pid": std::process::id()});
        if let Some(p) = &place {
            body["id"] = json!(p.id);
        }
        let Some(answer) = line.post("acquire", body, ACQUIRE_TIMEOUT).await else { break false };
        let Some(id) = answer["id"].as_str().map(str::to_string) else { break false };
        match &mut place {
            Some(p) => p.id = id,
            None => place = Some(Place { line: line.clone(), id }),
        }
        // A grant carries the reason too when the whole wait fitted in one held request.
        if let Some(r) = answer["reason"].as_str() {
            reason = Some(r.to_string());
        }
        match answer["state"].as_str() {
            Some("granted") => break true,
            Some("waiting") if started.elapsed() < max && abort.borrow().is_none() => {}
            _ => break false,
        }
    };
    let note = waited_note(started.elapsed(), reason.as_deref(), granted);
    Queued { place: place.filter(|_| granted), note }
}

/// `acquireHeavySlotForCommand`: waits for a place on the server at `base`; with
/// no place the command should simply run. A Stop answers at once; the request in
/// flight ends on its own and gives back what it was granted.
pub async fn place_for(base: &str, command: &str, abort: &watch::Receiver<Option<String>>) -> Queued {
    let max = max_wait();
    let base = base.trim_end_matches('/');
    if max.is_zero() || base.is_empty() || !is_heavy(command) {
        return Queued::default();
    }
    let Some(http) = crate::mcp::client() else { return Queued::default() };
    let line = Line { http, base: base.to_string() };
    let mut stop = abort.clone();
    let asking = tokio::spawn(stand(line, label(command), max, abort.clone()));
    let stopped = async move { drop(stop.wait_for(Option::is_some).await) };
    tokio::select! {
        got = asking => got.unwrap_or_default(),
        () = stopped => Queued::default(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The cases of `heavy-command.matrix.test.ts` and `heavy-slot-default.test.ts`.
    #[test]
    fn heavy_commands_are_recognised_on_every_path() {
        let heavy = [
            r#"bun -e 'import {chromium} from "playwright"; await chromium.launch()'"#,
            r#"node -e "require('playwright').chromium.launch()""#,
            "bun test",
            "colima start",
            "npx next dev",
            "bun run next dev -p 3001",
        ];
        for c in heavy {
            for path in [c.to_string(), format!("npm run x # {c}\n{c}"), format!("bash -c '{}'", c.replace('\'', "'\\''")), format!("cd app && {c}")] {
                assert!(is_heavy(&path), "{path}");
            }
        }
        for c in ["bun run typecheck", "bun test server/x.test.ts", "npx tsc --noEmit", "eslint .", "cargo test", "cargo tauri build", "cargo run --release", "cargo nextest run", "cargo +nightly build"] {
            assert!(is_heavy(c), "{c}");
        }
        for c in ["ls", "ls -la", "git status", "echo next developer", "colima status", "cargo fmt", "tsc --lsp", "cat package.json"] {
            assert!(!is_heavy(c), "{c}");
        }
        // A heavy command named in a text the program only reads or writes.
        for c in [
            r##"git grep "cargo test""##,
            "rg 'cargo test' .",
            r##"git commit -m "fix cargo test""##,
            r##"cd app && git grep -n "bun test" -- .github | head -20"##,
            r##"board-card "cargo test waits in the line""##,
            r##"echo "run bun test later" > notes.md"##,
            r##"x=$(grep -c "bun test" package.json)"##,
            r##"sed -i "s/bun test/bun run test/" README.md"##,
            "cat > notes.md <<'EOF'\nRun cargo test first.\nEOF",
            r##"git commit -m "$(cat <<'EOF'
fix: cargo test waits
EOF
)""##,
        ] {
            assert!(!is_heavy(c), "{c}");
        }
        // The same text where something runs it.
        for c in [
            r##"bash -c "cargo test""##,
            r##"ssh host "cargo test""##,
            r##"offload "cargo test""##,
            r##"node -e "require('child_process').execSync('bun test')""##,
            r##"echo "bun test" | sh"##,
            r##"git rebase -x "bun test" main"##,
            r##"echo "$(bun test)""##,
            r##"bash -c "$(echo 'bun test')""##,
            "bash <<'EOF'\ncargo test\nEOF",
            "cat > run.sh <<'EOF'\nbun test\nEOF\nbash run.sh",
            r##"git grep "x" && cargo test"##,
        ] {
            assert!(is_heavy(c), "{c}");
        }
    }

    /// A server that answers one `acquire` per entry, after its delay; anything later (the release) gets `{}`.
    pub(crate) fn fake_line(answers: Vec<(u64, Value)>) -> String {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut answers = answers.into_iter();
            for stream in listener.incoming() {
                let mut reader = BufReader::new(stream.unwrap());
                let (mut line, mut length) = (String::new(), 0);
                while reader.read_line(&mut line).unwrap() > 0 && line != "\r\n" {
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                    line.clear();
                }
                reader.read_exact(&mut vec![0; length]).unwrap();
                let (delay, body) = answers.next().unwrap_or((0, json!({})));
                std::thread::sleep(Duration::from_millis(delay));
                let body = body.to_string();
                let _ = write!(reader.get_mut(), "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len());
            }
        });
        base
    }

    #[test]
    fn a_wait_past_its_ceiling_is_told_with_its_reason() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let waiting = json!({"state": "waiting", "id": "w1", "position": 1, "reason": "cpu busy (92%)"});
        let base = fake_line(vec![(1_100, waiting)]);
        let line = Line { http: crate::mcp::client().unwrap(), base };
        let (_tx, abort) = watch::channel(None);
        let got = rt.block_on(stand(line, "cargo test".into(), Duration::from_secs(1), abort));
        assert!(got.place.is_none());
        assert_eq!(got.note.as_deref(), Some("[heavy commands queue: waited 1s (cpu busy (92%)), gave up and ran without a place]"));
    }

    #[test]
    fn a_command_that_did_not_stand_in_line_says_nothing() {
        assert_eq!(waited_note(Duration::from_secs(5), None, true), None);
        assert_eq!(waited_note(Duration::from_millis(400), Some("cpu busy (92%)"), true), None);
    }

    /// A server that answers one `acquire` per entry, after its delay; anything later (the release) gets `{}`.
    pub(crate) fn fake_line(answers: Vec<(u64, Value)>) -> String {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut answers = answers.into_iter();
            for stream in listener.incoming() {
                let mut reader = BufReader::new(stream.unwrap());
                let (mut line, mut length) = (String::new(), 0);
                while reader.read_line(&mut line).unwrap() > 0 && line != "\r\n" {
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap();
                    }
                    line.clear();
                }
                reader.read_exact(&mut vec![0; length]).unwrap();
                let (delay, body) = answers.next().unwrap_or((0, json!({})));
                std::thread::sleep(Duration::from_millis(delay));
                let body = body.to_string();
                let _ = write!(reader.get_mut(), "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len());
            }
        });
        base
    }

    #[test]
    fn a_wait_past_its_ceiling_is_told_with_its_reason() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let waiting = json!({"state": "waiting", "id": "w1", "position": 1, "reason": "cpu busy (92%)"});
        let base = fake_line(vec![(1_100, waiting)]);
        let line = Line { http: crate::mcp::client().unwrap(), base };
        let (_tx, abort) = watch::channel(None);
        let got = rt.block_on(stand(line, "cargo test".into(), Duration::from_secs(1), abort));
        assert!(got.place.is_none());
        assert_eq!(got.note.as_deref(), Some("[heavy commands queue: waited 1s (cpu busy (92%)), gave up and ran without a place]"));
    }

    #[test]
    fn a_command_that_did_not_stand_in_line_says_nothing() {
        assert_eq!(waited_note(Duration::from_secs(5), None, true), None);
        assert_eq!(waited_note(Duration::from_millis(400), Some("cpu busy (92%)"), true), None);
    }

    #[test]
    fn the_label_is_one_short_line() {
        assert_eq!(label("  bun\n\ttest   x "), "bun test x");
        assert_eq!(label(&"a".repeat(200)).len(), 80);
    }
}
