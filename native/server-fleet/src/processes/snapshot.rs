//! `lib/process-snapshot.ts`: the three `ps` reads of the swap freezer. `None`
//! means `ps` did not answer, never the same as an empty answer.

use std::collections::HashMap;
use std::time::Duration;

use super::{js_space, tree};
use crate::ports::processes::{Capture, ProcessTableParser, PsRow};

const PS_TIMEOUT: Duration = Duration::from_secs(4);

async fn run_ps(capture: &impl Capture, args: &[&str]) -> Option<String> {
    let mut argv = vec!["/bin/ps"];
    argv.extend_from_slice(args);
    // `lstart` prints month and day names in the user's locale.
    capture.capture(&argv, PS_TIMEOUT, &[("LC_ALL", "C")]).await
}

pub async fn read_process_table(capture: &impl Capture, parser: &impl ProcessTableParser) -> Option<Vec<PsRow>> {
    let text = run_ps(capture, &["-axo", "pid=,ppid=,pgid=,time=,command=", "-ww"]).await?;
    Some(parser.parse_process_table(&text))
}

async fn per_pid(capture: &impl Capture, columns: &str, pids: &[u32], one_word: bool) -> Option<HashMap<u32, String>> {
    if pids.is_empty() {
        return Some(HashMap::new());
    }
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let text = run_ps(capture, &["-o", columns, "-p", &list]).await?;
    Some(
        text.split('\n')
            .filter_map(tree::number_and_rest)
            .filter(|(_, rest)| !one_word || !rest.contains(js_space))
            .map(|(pid, rest)| (pid, rest.to_string()))
            .collect(),
    )
}

/// `pid -> lstart`.
pub async fn read_start_times(capture: &impl Capture, pids: &[u32]) -> Option<HashMap<u32, String>> {
    per_pid(capture, "pid=,lstart=", pids, false).await
}

/// `pid -> stat`.
pub async fn read_process_states(capture: &impl Capture, pids: &[u32]) -> Option<HashMap<u32, String>> {
    per_pid(capture, "pid=,stat=", pids, true).await
}
