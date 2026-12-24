//! A child's transcript for the runtime: the fold of `subagent-result.ts` over
//! a tail, the path of the CLI's file and the line parsing of the tracker.

use std::path::PathBuf;

use topics_server_chat::external::claude_transcript_path::claude_transcript_path;
use topics_server_claude_code::session::state::{parse_jsonl_line, LineKind};
use topics_server_native_agent::ports::{ChildTally, ChildTranscripts, Ending, TranscriptEvent};
use topics_server_native_agent::subagent::types::Outcome;
use topics_server_shared::server::file_tail::{open_tail, read_file_end, read_tail, FileTail};
use topics_server_shared::server::subagent_result as fold;

pub(crate) struct Transcripts {
    pub(crate) home: PathBuf,
}

struct Tally {
    tail: FileTail,
    /// A last line still being written: folded once it ends.
    partial: String,
    tally: fold::TranscriptTally,
}

fn outcome(o: &fold::SubAgentOutcome) -> Option<Outcome> {
    serde_json::to_value(o).and_then(serde_json::from_value).ok()
}

impl ChildTally for Tally {
    fn offset(&self) -> u64 {
        self.tail.offset
    }

    fn read_appended(&mut self) {
        let Ok(read) = read_tail(&mut self.tail, u64::MAX) else { return };
        if read.text.is_empty() {
            return;
        }
        let chunk = std::mem::take(&mut self.partial) + &read.text;
        let Some(end) = chunk.rfind('\n') else {
            self.partial = chunk;
            return;
        };
        self.partial = chunk[end + 1..].to_string();
        let lines: Vec<&str> = chunk[..end].split('\n').filter(|l| !l.is_empty()).collect();
        fold::tally_lines(&mut self.tally, &lines);
    }

    fn prompts(&self) -> i64 {
        self.tally.prompts
    }

    fn model(&self) -> Option<String> {
        self.tally.model.clone()
    }

    fn awaits_background(&self) -> bool {
        fold::tally_awaits_background(&self.tally)
    }

    fn forget_turns(&mut self, up_to: i64) {
        fold::forget_turns(&mut self.tally, up_to);
    }

    fn pending_turns(&self, turns_reported: i64, seeded_at: Option<f64>, now: i64, undelivered_reported: bool) -> Vec<(i64, Outcome)> {
        let state = fold::PendingState { turns_reported, seeded_at, now: now as f64, undelivered_reported };
        fold::pending_tally_turns(&self.tally, state).iter().filter_map(|t| Some((t.turn, outcome(&t.outcome)?))).collect()
    }

    fn turn_duration_ms(&self, turn: i64) -> Option<i64> {
        fold::tally_turn_duration_ms(&self.tally, turn).map(|ms| ms as i64)
    }
}

impl ChildTranscripts for Transcripts {
    fn path(&self, cwd: &str, claude_session_id: &str) -> String {
        claude_transcript_path(&self.home, cwd, claude_session_id).to_string_lossy().into_owned()
    }

    fn open(&self, path: &str) -> Box<dyn ChildTally> {
        Box::new(Tally { tail: open_tail(path, 0), partial: String::new(), tally: fold::empty_tally() })
    }

    fn ending_turn(&self, lines: Option<&[String]>, ending: Ending<'_>) -> Option<(i64, Outcome)> {
        let state = fold::EndingState {
            turns_reported: ending.turns_reported,
            undelivered_reported: ending.undelivered_reported,
            ending: ending.ending.to_string(),
            exit_code: ending.exit_code.map(Into::into),
        };
        let verdict = fold::ending_child_turn(lines, &state)?;
        Some((verdict.turn, outcome(&verdict.outcome)?))
    }

    fn child_model(&self, lines: &[String]) -> Option<String> {
        fold::child_model(lines)
    }

    fn turn_duration_ms(&self, lines: &[String], turn: i64) -> Option<i64> {
        fold::turn_duration_ms(lines, turn).map(|ms| ms as i64)
    }

    fn parse_line(&self, line: &str) -> Option<TranscriptEvent> {
        let event = parse_jsonl_line(line)?;
        let kind = match event.kind {
            LineKind::Assistant => "assistant",
            LineKind::ToolUse => "tool_use",
            _ => "other",
        };
        Some(TranscriptEvent {
            kind: kind.into(),
            name: event.name.as_ref().and_then(|n| n.as_str()).map(str::to_string),
            input: event.input,
            raw: event.raw,
        })
    }

    fn read_end(&self, path: &str, max_bytes: u64) -> Option<String> {
        read_file_end(path, max_bytes).ok().flatten().map(|end| end.text)
    }
}
