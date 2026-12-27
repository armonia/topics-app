//! Talks to `parity/records-report.test.ts`: one JSON request per line on stdin,
//! one JSON answer per line on stdout. Not a server.

use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde_json::{json, Map, Value};
use topics_server_landing::records::report_checks::{
    check_report, extract_claims, git_questions, BoardLinks, Claim, Finding, OffMain, RepoProbe,
};
use topics_server_landing::records::report_probe::{probe_for_root, SearchContext};
use topics_server_landing::testing::LocalRunner;

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn texts(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|a| a.iter().map(text).collect())
        .unwrap_or_default()
}

fn known_ids(request: &Value) -> Option<HashSet<String>> {
    request["knownIds"]
        .is_array()
        .then(|| texts(&request["knownIds"]).into_iter().collect())
}

fn board(request: &Value) -> Option<BoardLinks> {
    let board = request["board"].as_object()?;
    let rows = board.get("blockedBy")?.as_array()?;
    Some(BoardLinks {
        self_id: board.get("selfId").map(text).unwrap_or_default(),
        blocked_by: rows
            .iter()
            .map(|row| (text(&row[0]), row[1].as_str().map(str::to_string)))
            .collect(),
    })
}

/// The injected probe of the test, described as data: lists, or rules from a seed.
struct Described<'a> {
    spec: &'a Value,
}

impl Described<'_> {
    fn picked(&self, kind: u64, value: &str, modulo: u64) -> Option<bool> {
        let seed = self.spec["seed"].as_u64()?;
        let sum: u64 = value.encode_utf16().map(u64::from).sum();
        Some((sum + seed + kind) % modulo == 0)
    }

    fn listed(&self, key: &str, value: &str) -> bool {
        texts(&self.spec[key]).iter().any(|v| v == value)
    }
}

impl RepoProbe for Described<'_> {
    fn sha_exists(&self, sha: &str) -> bool {
        !self
            .picked(0, sha, 3)
            .unwrap_or_else(|| self.spec["allMissing"] == true || self.listed("missing", sha))
    }
    fn sha_search_unverifiable_locations(&self, sha: &str) -> Vec<String> {
        match self.picked(1, sha, 7) {
            Some(true) => vec!["~/u".into(), "/v".into()],
            Some(false) => Vec::new(),
            None => texts(&self.spec["unverifiable"][sha]),
        }
    }
    fn sha_search_locations(&self, sha: &str) -> Vec<String> {
        match self.picked(2, sha, 2) {
            Some(true) => vec!["~".into(), "~/r".into()],
            Some(false) => Vec::new(),
            None => texts(&self.spec["locations"][sha]),
        }
    }
    fn sha_off_main(&self, sha: &str) -> Option<OffMain> {
        match self.picked(3, sha, 4) {
            Some(false) => None,
            Some(true) => Some(OffMain {
                repo: "~/o".into(),
                branches: if self.picked(4, sha, 2) == Some(true) {
                    Vec::new()
                } else {
                    vec!["a".into(), "b".into()]
                },
            }),
            None => {
                let off = self.spec["offMain"].get(sha)?;
                Some(OffMain {
                    repo: text(&off["repo"]),
                    branches: texts(&off["branches"]),
                })
            }
        }
    }
    fn migrations(&self) -> Vec<String> {
        texts(&self.spec["migrations"])
    }
    fn file_matches(&self, citation: &str) -> bool {
        !self
            .picked(5, citation, 3)
            .unwrap_or_else(|| self.listed("absent", citation))
    }
    fn read_migration(&self, name: &str) -> String {
        text(&self.spec["texts"][name])
    }
    fn read_line(&self, path: &str, line: u64) -> Option<String> {
        if self.picked(7, path, 3) == Some(true) {
            return None;
        }
        match self.picked(8, path, 2) {
            Some(true) => Some("const dispatchIdleMin = 1".into()),
            Some(false) => Some("nothing here".into()),
            None => self.spec["lines"][format!("{path}:{line}")]
                .as_str()
                .map(str::to_string),
        }
    }
    fn symbol_in_history(&self, name: &str) -> bool {
        !self
            .picked(6, name, 2)
            .unwrap_or_else(|| self.listed("unwritten", name))
    }
}

fn claim_json(claim: &Claim) -> Value {
    match claim {
        Claim::Sha(v) => json!({ "kind": "sha", "value": v }),
        Claim::Migration(n) => json!({ "kind": "migrazione", "number": n }), // allow-italian: the claim kind Bun writes
        Claim::File { path, line: None } => json!({ "kind": "file", "path": path }),
        Claim::File {
            path,
            line: Some(line),
        } => {
            // Whole numbers without ".0", as JSON.stringify writes them.
            let line = if line.fract() == 0.0 && *line < 1e15 {
                json!(*line as u64)
            } else {
                json!(line)
            };
            json!({ "kind": "file", "path": path, "line": line })
        }
        Claim::Symbol(name) => json!({ "kind": "simbolo", "name": name }), // allow-italian: the claim kind Bun writes
        Claim::Card(v) => json!({ "kind": "card", "value": v }),
    }
}

fn findings_json(findings: &[Finding]) -> Value {
    findings
        .iter()
        .map(|f| json!({ "code": f.code, "detail": f.detail }))
        .collect()
}

/// Everything a prepared (or blank) probe says about what the reports cite.
fn answers_json(
    probe: &dyn RepoProbe,
    reports: &[String],
    known: Option<&HashSet<String>>,
    board: Option<&BoardLinks>,
) -> Value {
    let (mut shas, mut files, mut symbols, mut lines) =
        (Map::new(), Map::new(), Map::new(), Map::new());
    for claim in reports.iter().flat_map(|r| extract_claims(r, known)) {
        match claim {
            Claim::Sha(sha) => {
                let off = probe
                    .sha_off_main(&sha)
                    .map(|o| json!({ "repo": o.repo, "branches": o.branches }));
                let answer = json!({
                    "exists": probe.sha_exists(&sha),
                    "locations": probe.sha_search_locations(&sha),
                    "unverifiable": probe.sha_search_unverifiable_locations(&sha),
                    "offMain": off,
                });
                shas.insert(sha, answer);
            }
            Claim::File { path, line } => {
                files.insert(path.clone(), json!(probe.file_matches(&path)));
                if let Some(line) = line {
                    let number = line as u64;
                    lines.insert(
                        format!("{path}:{number}"),
                        json!(probe.read_line(&path, number)),
                    );
                }
            }
            Claim::Symbol(name) => {
                let answer = probe.symbol_in_history(&name);
                symbols.insert(name, json!(answer));
            }
            _ => {}
        }
    }
    let mut migrations = probe.migrations();
    let bodies: BTreeMap<String, String> = migrations
        .iter()
        .map(|m| (m.clone(), probe.read_migration(m)))
        .collect();
    let order = std::mem::take(&mut migrations);
    let findings: Vec<Value> = reports
        .iter()
        .map(|r| findings_json(&check_report(r, probe, known, board)))
        .collect();
    json!({
        "findings": findings, "shas": shas, "files": files, "symbols": symbols, "lines": lines,
        "migrations": order, "texts": bodies,
    })
}

fn answer(request: &Value) -> Value {
    let known = known_ids(request);
    let known = known.as_ref();
    let board = board(request);
    let reports = texts(&request["reports"]);
    match request["op"].as_str().unwrap_or_default() {
        "claims" => reports
            .iter()
            .map(|r| {
                let q = git_questions(r, known);
                json!({
                    "claims": extract_claims(r, known).iter().map(claim_json).collect::<Vec<_>>(),
                    "questions": { "shas": q.shas, "citesFiles": q.cites_files, "symbols": q.symbols },
                })
            })
            .collect(),
        "check" => {
            let probe = Described { spec: &request["probe"] };
            reports.iter().map(|r| findings_json(&check_report(r, &probe, known, board.as_ref()))).collect()
        }
        "probe" => {
            let root = text(&request["root"]);
            let probe = probe_for_root(Path::new(&root));
            if request["prepare"] == false {
                return answers_json(&probe.unasked(), &reports, known, board.as_ref());
            }
            let context = SearchContext {
                known_roots: texts(&request["knownRoots"]),
                home: request["home"].as_str().map(PathBuf::from),
                known_ids: known.cloned().unwrap_or_default(),
            };
            let answers = probe.prepare(&LocalRunner, &reports, &context);
            answers_json(&answers, &reports, known, board.as_ref())
        }
        "bench" => {
            let probe = Described { spec: &request["probe"] };
            let started = Instant::now();
            let found: usize = reports.iter().map(|r| check_report(r, &probe, known, board.as_ref()).len()).sum();
            json!({ "ms": started.elapsed().as_secs_f64() * 1000.0, "findings": found })
        }
        other => json!({ "error": format!("unknown op {other}") }),
    }
}

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(request) => answer(&request),
            Err(error) => json!({ "error": error.to_string() }),
        };
        if writeln!(stdout, "{reply}")
            .and_then(|()| stdout.flush())
            .is_err()
        {
            break;
        }
    }
}
