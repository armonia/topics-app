//! Who writes the six tables that more than one part of the server cares about.
//! A new file with an `INSERT`, `UPDATE` or `DELETE` on one of them fails here:
//! the statement belongs in a file already named, next to the rules of that
//! table, or the list says why not.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Table, file (or folder, ending in `/`) under `native/`, what it writes there.
const WRITERS: &[(&str, &str, &str)] = &[
    // `tasks`: the card rules. `server-tasks` owns the table.
    ("tasks", "server-tasks/src/", "the owner: the service and `rows.rs`"),
    ("tasks", "server-shared/src/server/delegated_agent_start.rs", "a delegated run queues a card with its audit, in one transaction"),
    ("tasks", "server-nodes/src/ingress.rs", "a mirrored card: its remote id and the cards that waited on the one it replaces"),
    ("tasks", "server-system-around/src/integrations/retry_ceiling.rs", "three counter columns of a retry, named by the caller"),
    ("tasks", "server-system-around/src/security/identities.rs", "two people merged into one, in the transaction of the merge"),
    ("tasks", "server-app/src/wire/test_surface/cards.rs", "the seeds of `/api/test`, mounted only for a test"),
    // `projects`
    ("projects", "server-shared/src/services/project_store.rs", "the store of the registry"),
    ("projects", "server-db/src/steps.rs", "a migration step"),
    ("projects", "server-projects/src/writes.rs", "the registry routes, behind `world_refusal`"),
    ("projects", "server-app/src/wire/tasks_api/board/projects.rs", "a folder made for a new board"),
    // `project_quota`
    ("project_quota", "server-shared/src/services/project_pause.rs", "the brake and the chosen limit"),
    ("project_quota", "server-metering/src/money/project_limit.rs", "the limit with its unit, set from the money screen"),
    // `ui_state`: every writer takes the next `server_seq` in its own transaction.
    ("ui_state", "server-db/src/steps.rs", "a migration step"),
    ("ui_state", "server-prefs/src/ui_state_write.rs", "what a client saves"),
    ("ui_state", "server-app/src/wire/db.rs", "the repairs of boot"),
    ("ui_state", "server-app/src/wire/test_surface/data.rs", "the seeds of `/api/test`, mounted only for a test"),
    ("ui_state", "server-app/src/wire/shared.rs", "a rewrite of every record"),
    ("ui_state", "server-app/src/wire/chat_api/topics/ports.rs", "a chat taken out of the panes"),
    ("ui_state", "server-chat-around/src/relocate_pane.rs", "a pane moved to another project"),
    ("ui_state", "server-chat/src/external/topic_browser_teardown.rs", "the browser rows of a chat that goes"),
    ("ui_state", "server-projects/src/writes.rs", "a project unpinned"),
    ("ui_state", "server-tasks/src/side/runs/", "the tabs of a card's run"),
    ("ui_state", "server-chat-api/src/deletion/rows.rs", "the rows of a chat deleted forever"),
    // `topics`
    ("topics", "server-chat-api/src/deletion/rows.rs", "a chat deleted forever"),
    ("topics", "server-app/src/wire/metering/money/quota_fixture.rs", "the fixture of the quota tests, compiled only for them"),
    ("topics", "server-chat-around/src/utils/topics.rs", "the chat row, its browser state and last activity"),
    ("topics", "server-shared/src/services/permission_policy.rs", "the permission level"),
    ("topics", "server-chat/src/checks/permission_policy.rs", "the permission level, as the chat routes set it"),
    ("topics", "server-tasks/src/service/write.rs", "a card moved to another board takes its chats, inside `write_keeping_policies`"),
    ("topics", "server-app/src/wire/dispatcher/host_ports/chats.rs", "the routing of a card's chat, only while unset"),
    ("topics", "server-app/src/wire/chat_api/topics/ports.rs", "order and deletion from the list"),
    ("topics", "server-app/src/wire/chat_api/sessions/ports.rs", "a chat made for a session"),
    ("topics", "server-chat/src/resume/side_question.rs", "a side question's chat thrown away"),
    ("topics", "server-prompt/src/thread/statements.rs", "a thread made from a message"),
    ("topics", "server-db/src/steps.rs", "a migration step"),
    ("topics", "server-db/src/auto_model.rs", "what Automatic decided for the chat and the prompt size it decides on"),
    // `app_settings`
    ("app_settings", "server-shared/src/services/app_settings.rs", "the store"),
    ("app_settings", "server-prefs/src/settings.rs", "the settings route"),
    ("app_settings", "server-providers/src/host/settings.rs", "the provider settings"),
    ("app_settings", "server-tasks/src/service/", "the board's automatic dispatch"),
    ("app_settings", "server-system-around/src/integrations/model_follow.rs", "a model renamed, only while the old one is set"),
];

const TABLES: [&str; 6] = ["projects", "project_quota", "tasks", "ui_state", "topics", "app_settings"];

/// The tables a source writes: the word after `INTO`, `UPDATE` or `FROM` of a
/// statement. Comment lines do not count.
fn written(source: &str) -> BTreeSet<&'static str> {
    let code: String = source.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join(" ");
    let words: Vec<&str> = code.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
    let is = |word: Option<&&str>, keyword: &str| word.is_some_and(|w| *w == keyword);
    let mut found = BTreeSet::new();
    for (at, word) in words.iter().enumerate() {
        let Some(table) = TABLES.iter().find(|t| *t == word) else { continue };
        let back = |n: usize| at.checked_sub(n).and_then(|i| words.get(i));
        let insert = is(back(1), "INTO") && (is(back(2), "INSERT") || is(back(2), "REPLACE") || is(back(3), "OR"));
        let update = is(back(1), "UPDATE") || (is(back(3), "UPDATE") && is(back(2), "OR"));
        let delete = is(back(1), "FROM") && is(back(2), "DELETE");
        if insert || update || delete {
            found.insert(*table);
        }
    }
    found
}

/// Production sources only: no test module, test file, driver or fake.
fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, String)>) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if !["bin", "tests", "fixtures", "testing", "fake", "driver", "parity"].contains(&name.as_str()) {
                walk(&path, root, out);
            }
        } else if name.ends_with(".rs") && !name.ends_with("_tests.rs") && name != "tests.rs" && name != "driver.rs" && !name.starts_with("parity") {
            let mut source = std::fs::read_to_string(&path).unwrap();
            if let Some(at) = test_module(&source) {
                source.truncate(at);
            }
            out.push((path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"), source));
        }
    }
}

/// Where the test module starts: a `cfg` naming `test` in front of a `mod`.
fn test_module(source: &str) -> Option<usize> {
    ["#[cfg(test)]", "#[cfg(all(test"].iter().flat_map(|mark| source.match_indices(mark)).map(|(at, _)| at).filter(|at| {
        let next = source[*at..].split_once('\n').map_or("", |(_, rest)| rest.trim_start());
        next.starts_with("mod ") || next.starts_with("pub mod ") || next.starts_with("pub(crate) mod ")
    }).min()
}

#[test]
fn only_the_named_files_write_the_shared_tables() {
    let native = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut sources = Vec::new();
    for crate_dir in std::fs::read_dir(native).unwrap().flatten() {
        let src = crate_dir.path().join("src");
        if crate_dir.file_name().to_string_lossy().starts_with("server-") && src.is_dir() {
            walk(&src, native, &mut sources);
        }
    }
    let covers = |entry: &str, file: &str| if entry.ends_with('/') { file.starts_with(entry) } else { file == entry };
    let mut used = BTreeMap::new();
    let mut unnamed = Vec::new();
    for (file, source) in &sources {
        for table in written(source) {
            match WRITERS.iter().position(|(t, entry, _)| *t == table && covers(entry, file)) {
                Some(at) => *used.entry(at).or_insert(0) += 1,
                None => unnamed.push(format!("{table}: {file}")),
            }
        }
    }
    unnamed.sort();
    assert!(unnamed.is_empty(), "a new writer of a shared table:\n{}", unnamed.join("\n"));
    let stale: Vec<_> = WRITERS.iter().enumerate().filter(|(at, _)| !used.contains_key(at)).map(|(_, (t, f, _))| format!("{t}: {f}")).collect();
    assert!(stale.is_empty(), "named here and writing nothing:\n{}", stale.join("\n"));
}

#[test]
fn a_statement_is_seen_and_a_comment_is_not() {
    let source = "db.execute(\"INSERT OR IGNORE INTO ui_state (k)\");\n// UPDATE tasks SET x\n\"UPDATE topics SET a = 1\" \"DELETE\n FROM projects\"";
    assert_eq!(written(source).into_iter().collect::<Vec<_>>(), ["projects", "topics", "ui_state"]);
}
