//! `session-replay`: see `bench/session-replay/README.md`.

use std::path::{Path, PathBuf};
use std::process::exit;

use serde_json::{json, Map, Value};
use topics_server_session_replay::arms::{play, Arm, Outcome, Programs, ARMS};
use topics_server_session_replay::recording::Recording;
use topics_server_session_replay::{history, verdict};

const USAGE: &str = "session-replay [--arm card|chat|channel|claude-code]... [--checkout DIR] [--server FILE] [--json FILE] [--write-bounds WHY]
session-replay record [--system CHARS] < history.json > recording.json

Replays the recordings of bench/session-replay on the real server, against a model that answers from them.
--write-bounds takes the numbers of this run as the new bounds and adds them, with the reason, to what spec-flow shows.
Exit 0: within the bounds. 1: something got worse. 2: it could not be measured.";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let done = match args.first().map(String::as_str) {
        Some("--help" | "-h") => {
            println!("{USAGE}");
            Ok(true)
        }
        Some("record") => record(&args[1..]),
        _ => replay(&args),
    };
    match done {
        Ok(true) => {}
        Ok(false) => exit(1),
        Err(error) => {
            eprintln!("session-replay: {error}");
            exit(2);
        }
    }
}

fn record(args: &[String]) -> Result<bool, String> {
    let system = match args {
        [] => 0,
        [flag, chars] if flag == "--system" => chars.parse().map_err(|_| "--system: a number of characters")?,
        _ => return Err(USAGE.into()),
    };
    let history: Value = serde_json::from_reader(std::io::stdin().lock()).map_err(|e| format!("history: {e}"))?;
    println!("{}", serde_json::to_string_pretty(&Recording::from_history(&history, system)?.to_json()).unwrap_or_default());
    Ok(true)
}

fn on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(name)).find(|file| file.is_file())
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).unwrap_or_default() + "\n";
    std::fs::write(path, text).map_err(|e| format!("{}: {e}", path.display()))
}

fn replay(args: &[String]) -> Result<bool, String> {
    let (mut arms, mut write_bounds, mut json_out) = (Vec::new(), None, None);
    let mut checkout = std::env::current_dir().map_err(|e| e.to_string())?;
    let mut server = std::env::var_os("TOPICS_SERVER_BIN").map(PathBuf::from);
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let mut value = || rest.next().ok_or_else(|| format!("{arg}: a value is missing"));
        match arg.as_str() {
            "--arm" => arms.push(value().and_then(|name| Arm::named(name).ok_or_else(|| format!("no arm called {name}")))?),
            "--checkout" => checkout = PathBuf::from(value()?),
            "--server" => server = Some(PathBuf::from(value()?)),
            "--json" => json_out = Some(PathBuf::from(value()?)),
            "--write-bounds" => write_bounds = Some(value()?.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    let programs = Programs { server: server.unwrap_or_else(|| checkout.join("server-rs/target/release/topics-server-rs")), claude: on_path("claude"), checkout };
    if !programs.server.is_file() {
        return Err(format!("no server at {}: build it, or name it with --server", programs.server.display()));
    }
    let folder = programs.checkout.join("bench/session-replay");
    let bounds_file = folder.join("bounds.json");
    let mut bounds = read_json(&bounds_file).or_else(|e| if write_bounds.is_some() { Ok(json!({})) } else { Err(e) })?;

    let asked = !arms.is_empty();
    if !asked {
        arms.extend(ARMS);
    }
    let mut results: Vec<(&str, Option<Outcome>)> = Vec::new();
    let mut good = true;
    println!("{:<12} {:>8} {:>9} {:>9} {:>9} {:>7} {:>7} {:>9} {:>8}", "", "requests", "first", "input", "uncached", "cache", "breaks", "start ms", "step ms");
    for arm in arms {
        if arm.needs_claude() && programs.claude.is_none() {
            if asked {
                return Err(format!("{}: the `claude` program is not on this machine", arm.name()));
            }
            println!("{:<12} not measured: the `claude` program is not on this machine", arm.name());
            results.push((arm.name(), None));
            continue;
        }
        let recording = std::fs::read_to_string(folder.join(format!("{}.json", arm.recording()))).map_err(|e| format!("{}: {e}", arm.recording()))?;
        let recording = Recording::parse(&recording).map_err(|e| format!("{}: {e}", arm.recording()))?;
        let outcome = play(arm, &recording, &programs).map_err(|e| format!("{}: {e}", arm.name()))?;
        print_row(arm, &outcome);
        // Claude Code is what the others are compared with: nothing here can make it worse.
        if write_bounds.is_some() && arm != Arm::ClaudeCode {
            bounds[arm.name()] = verdict::bounds(&outcome);
        } else if arm != Arm::ClaudeCode {
            for fault in verdict::worse(&outcome, &bounds[arm.name()]) {
                println!("  WORSE {fault}");
                good = false;
            }
        }
        results.push((arm.name(), Some(outcome)));
    }
    if let Some(why) = write_bounds {
        write_json(&bounds_file, &bounds)?;
        let file = programs.checkout.join("bench/sessions.json");
        let mut measures = read_json(&file)?;
        let measured: Vec<_> = results.iter().map(|(name, outcome)| (*name, outcome.as_ref())).collect();
        history::add_run(&mut measures, &history::today(), &why, &measured)?;
        write_json(&file, &measures)?;
    }
    if let Some(path) = json_out {
        let results: Map<String, Value> = results.iter().map(|(name, outcome)| (name.to_string(), outcome.as_ref().map_or(Value::Null, Outcome::to_json))).collect();
        write_json(&path, &json!({ "schema": "topics.bench.session-replay/1", "tokens": "characters / 3.5", "arms": results }))?;
    }
    Ok(good)
}

fn print_row(arm: Arm, o: &Outcome) {
    println!("{:<12} {:>8} {:>9} {:>9} {:>9} {:>6.1}% {:>7} {:>9.0} {:>8.0}", arm.name(), o.requests, o.first_total(), o.input, o.uncached, o.hit_pct(), o.breaks.len(), o.start_ms, o.between_ms);
    for at in &o.breaks {
        println!("  cache lost at {at}");
    }
}
