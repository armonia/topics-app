//! The turn's tool calls told in words, for the «⏳ Al lavoro…» line on Discord, WhatsApp and Telegram.
//!
//! A tool line arrives as `crate::engine::live_from` writes it, «<tool name>: <command, path or first argument>», cut at
//! 120 characters. 20/12: the chat showed exactly that («• bash: cd ~/Projects/... && grep ...»), and the person reading
//! it wants what the turn is doing, not the tool, the command or the path. Here each line becomes a short Italian phrase
//! («legge un file», «esegue i test»); nothing of the argument is ever copied out, only used to pick the phrase.
//!
//! The tool families are those of `shared/tool-detail.ts` (`SHELL_NAMES`, `READ_NAMES`, `EDIT_NAMES`, `WRITE_NAMES`,
//! `FETCH_NAMES`, `TODO_TOOL_NAMES`, the bridge and browser tools): the client groups the same aliases under one card, so
//! a name the client knows lands in the same family here. The client's own labels are English tool names («Shell»,
//! «Read»): there is no human phrase to reuse, hence the table below.

/// One step as the chat reads it. `many` is the phrase for a run of the same step, with `{n}` for the count; `None` for
/// a step that does not count («cerca nel codice» twice is still «cerca nel codice»).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Phrase {
    pub one: &'static str,
    pub many: Option<&'static str>,
}

const fn counted(one: &'static str, many: &'static str) -> Phrase {
    Phrase { one, many: Some(many) }
}

const fn plain(one: &'static str) -> Phrase {
    Phrase { one, many: None }
}

const READ: Phrase = counted("legge un file", "legge {n} file");
const IMAGE: Phrase = counted("guarda un'immagine", "guarda {n} immagini");
const EDIT: Phrase = counted("modifica un file", "modifica {n} file");
const WRITE: Phrase = counted("scrive un file", "scrive {n} file");
const CODE_SEARCH: Phrase = plain("cerca nel codice");
const FILE_SEARCH: Phrase = plain("cerca nei file");
const WEB_SEARCH: Phrase = plain("cerca sul web");
const WEB_READ: Phrase = counted("legge una pagina web", "legge {n} pagine web");
const WEB_OPEN: Phrase = counted("apre una pagina web", "apre {n} pagine web");
const BROWSER: Phrase = plain("usa il browser");
const SUB_AGENT: Phrase = counted("chiede a un sotto-agente", "chiede a {n} sotto-agenti");
const SUB_AGENT_FOLLOW: Phrase = plain("segue i sotto-agenti");
const SUB_AGENT_STOP: Phrase = counted("ferma un sotto-agente", "ferma {n} sotto-agenti");
const PLAN: Phrase = plain("aggiorna i passi del lavoro");
const ASK: Phrase = plain("ti fa una domanda");
const GUIDE: Phrase = plain("consulta una procedura");
const TOOLS: Phrase = plain("prepara gli strumenti");
const WAIT: Phrase = plain("aspetta un evento");
const WAIT_MAIL: Phrase = plain("aspetta una mail");
const PROCESS_READ: Phrase = plain("controlla un comando in corso");
const PROCESS_STOP: Phrase = counted("ferma un comando", "ferma {n} comandi");
const MAIL_READ: Phrase = plain("legge la posta");
const MAIL_SEND: Phrase = counted("prepara una mail", "prepara {n} mail");
const GOOGLE: Phrase = plain("usa Google");
const BOARD_READ: Phrase = plain("consulta la board");
const CARD_NEW: Phrase = counted("crea una card", "crea {n} card");
const CARD_EDIT: Phrase = counted("aggiorna una card", "aggiorna {n} card");
const SCHEDULE: Phrase = plain("gestisce un'attività programmata");
const CHAT_SEND: Phrase = plain("scrive in un'altra chat");
const CHAT_READ: Phrase = plain("legge un'altra chat");
const ORGANIZE: Phrase = plain("organizza le conversazioni");
const FLOW: Phrase = plain("avvia un flusso di lavoro");
const WORKTREE: Phrase = plain("prepara una copia di lavoro");
const OTHER_TOOL: Phrase = plain("usa uno strumento");
// shell commands, by what they do
const COMMAND: Phrase = counted("esegue un comando", "esegue {n} comandi");
const SCRIPT: Phrase = counted("esegue uno script", "esegue {n} script");
const TESTS: Phrase = plain("esegue i test");
const BUILD: Phrase = plain("compila il progetto");
const CHECKS: Phrase = plain("fa i controlli");
const CI_WAIT: Phrase = plain("aspetta la CI");
const CI_READ: Phrase = plain("controlla la CI");
const PR_MERGE: Phrase = counted("unisce una PR", "unisce {n} PR");
const PR_OPEN: Phrase = counted("apre una PR", "apre {n} PR");
const GITHUB: Phrase = plain("controlla GitHub");
const COMMIT: Phrase = plain("registra le modifiche");
const PUSH: Phrase = plain("pubblica le modifiche");
const MERGE: Phrase = plain("unisce le modifiche");
const REPO: Phrase = plain("controlla il repository");
const HTTP: Phrase = plain("chiama un servizio web");
const DATABASE: Phrase = plain("interroga un database");
const REMOTE: Phrase = plain("lavora su un'altra macchina");
const FOLDER: Phrase = plain("guarda una cartella");

/// The phrase for one tool line («bash: cargo test -p x» → «esegue i test»).
pub fn phrase(line: &str) -> Phrase {
    let (name, detail) = match line.split_once(':') {
        Some((n, d)) if !n.contains(char::is_whitespace) => (n.trim(), d.trim()),
        _ => (line.trim(), ""),
    };
    let lower = name.to_ascii_lowercase();
    // an MCP tool travels as `mcp__<server>__<tool>`: the family is the tool's
    let tool = lower.rsplit("__").next().unwrap_or(&lower);
    match tool {
        "bash" | "shell" | "exec_command" | "run_command" | "terminal" | "exec" | "run_script" => shell(detail),
        "read" | "read_file" | "view_file" | "view" | "notebookread" => {
            if is_image(detail) { IMAGE } else { READ }
        }
        "edit" | "edit_file" | "multiedit" | "apply_patch" | "apply_diff" | "str_replace_editor" | "str_replace" | "notebookedit" => EDIT,
        "write" | "write_file" | "create_file" => WRITE,
        "grep" | "glob" | "ls" | "lsp" | "search" | "codebase_search" => CODE_SEARCH,
        "websearch" | "web_search" => WEB_SEARCH,
        "webfetch" | "web_fetch" | "fetch" => WEB_READ,
        "open_browser_pane" | "browser_open" => WEB_OPEN,
        "close_browser_pane" | "import_chrome" | "request_login" => BROWSER,
        t if t.starts_with("browser_") => BROWSER,
        "task" | "agent" | "spawn_agent" | "send_to_agent" | "sendmessage" => SUB_AGENT,
        "read_agent" | "list_agents" | "taskoutput" => SUB_AGENT_FOLLOW,
        "stop_agent" | "taskstop" => SUB_AGENT_STOP,
        "todowrite" | "todo_write" | "taskcreate" | "task_create" | "taskupdate" | "task_update" | "update_goal_steps" | "set_goal" | "get_goal"
        | "close_goal" | "exitplanmode" | "enterplanmode" => PLAN,
        "askuserquestion" | "ask_user" | "ask_user_question" => ASK,
        "skill" => GUIDE,
        "toolsearch" | "tool_search" => TOOLS,
        "monitor" | "wait_for_condition" => WAIT,
        "wait_for_mail" | "cancel_mail_wait" => WAIT_MAIL,
        "bashoutput" | "read_process_output" | "list_processes" => PROCESS_READ,
        "killshell" | "stop_process" => PROCESS_STOP,
        "read_mail" | "search_mail" => MAIL_READ,
        "send_mail" => MAIL_SEND,
        "google_call" => GOOGLE,
        "list_tasks" | "get_task" | "list_global_tasks" | "get_global_task" => BOARD_READ,
        "create_task" | "create_global_task" => CARD_NEW,
        "update_task" | "update_global_task" | "comment_task" | "comment_global_task" | "label_task" => CARD_EDIT,
        "croncreate" | "crondelete" | "cronlist" => SCHEDULE,
        t if t.ends_with("_scheduled_job") || t.ends_with("_scheduled_jobs") => SCHEDULE,
        "send_chat_message" => CHAT_SEND,
        "read_chat_messages" => CHAT_READ,
        "switch_topic" | "new_topic" | "move_chat" | "move_session_to_project" | "create_project" | "open_project" | "resolve_tab" => ORGANIZE,
        "workflow" => FLOW,
        "enterworktree" | "exitworktree" => WORKTREE,
        _ => OTHER_TOOL,
    }
}

fn is_image(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic"].iter().any(|e| p.ends_with(e))
}

/// What a shell command does, from the commands it runs. A command line is split into statements (`&&`, `||`, `;`, new
/// lines); of each statement only the first command of its pipe counts, so «… | tail -3» is not a read and «ls | grep»
/// is not a search. The statement that says the most wins (`rank`): «cd repo && gh pr merge 323» merges a PR.
fn shell(cmd: &str) -> Phrase {
    let mut best: Option<(u8, Phrase)> = None;
    for statement in cmd.split(['\n', ';']).flat_map(|s| s.split("&&")).flat_map(|s| s.split("||")) {
        let head = statement.split('|').next().unwrap_or("");
        if let Some((rank, p)) = command(head)
            && best.is_none_or(|(r, _)| rank > r)
        {
            best = Some((rank, p));
        }
    }
    best.map_or(COMMAND, |(_, p)| p)
}

/// The words of one command without what only prepares it (`VAR=x`, `sudo`, `timeout 60`, a shell keyword), the program
/// reduced to its name («/usr/bin/grep» → «grep»).
fn words(head: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut skip_number = false;
    for raw in head.split_whitespace() {
        let w = raw.trim_start_matches(['(', '{', '!']).trim_matches(['"', '\'']);
        if out.is_empty() {
            if w.is_empty() || matches!(w, "sudo" | "env" | "time" | "nohup" | "command" | "exec" | "do" | "then" | "else" | "nice" | "caffeinate") {
                continue;
            }
            if w == "timeout" || w == "gtimeout" {
                skip_number = true;
                continue;
            }
            if skip_number && w.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                skip_number = false;
                continue;
            }
            // an assignment before the command; `d=$(git …)` runs the command it captures
            let mut w = w;
            if let Some((_, v)) = w.split_once('=').filter(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')) {
                match v.strip_prefix("$(").or_else(|| v.strip_prefix('`')) {
                    Some(inner) if !inner.is_empty() => w = inner,
                    _ => continue,
                }
            }
            out.push(w.rsplit('/').next().unwrap_or(w).to_ascii_lowercase());
        } else {
            out.push(w.to_ascii_lowercase());
        }
    }
    out
}

/// The phrase of one command and how much it says, or `None` for one that only moves around or prints (`cd`, `echo`).
fn command(head: &str) -> Option<(u8, Phrase)> {
    let w = words(head);
    let prog = w.first()?.as_str();
    let arg = |i: usize| w.get(i).map(String::as_str).unwrap_or("");
    let has = |needle: &str| w.iter().any(|x| x.as_str() == needle || x.starts_with(&format!("{needle}:")));
    let found = match prog {
        "cd" | "pushd" | "popd" | "echo" | "printf" | "export" | "true" | "false" | "sleep" | "set" | "source" | "." | "for" | "while"
        | "if" | "fi" | "done" | "esac" | "case" | "wait" | "local" | "read" | "exit" | "return" | "[" | "[[" | "test" | "unset"
        | "trap" | "}" | ")" => return None,
        "gh" => match (arg(1), arg(2)) {
            ("run", "watch") | ("pr", "checks") if has("--watch") || arg(2) == "watch" => (10, CI_WAIT),
            ("run", _) | ("pr", "checks") | ("workflow", _) => (10, CI_READ),
            ("pr", "merge") => (9, PR_MERGE),
            ("pr", "create") => (9, PR_OPEN),
            _ => (6, GITHUB),
        },
        "cargo" => match arg(1) {
            "test" | "nextest" => (8, TESTS),
            "build" | "check" | "run" => (7, BUILD),
            "clippy" | "fmt" => (7, CHECKS),
            _ => (5, COMMAND),
        },
        "bun" | "npm" | "pnpm" | "yarn" | "npx" | "bunx" => {
            let script = if arg(1) == "run" { arg(2) } else { arg(1) };
            if script == "test" || script.starts_with("test:") || has("vitest") || has("jest") || has("playwright") {
                (8, TESTS)
            } else if script.starts_with("build") || has("tsc") || has("vite") {
                (7, BUILD)
            } else if script.starts_with("check") || script.starts_with("lint") || script.starts_with("gates") || script.starts_with("typecheck") {
                (7, CHECKS)
            } else {
                (5, SCRIPT)
            }
        }
        "vitest" | "jest" | "pytest" | "playwright" | "xctest" => (8, TESTS),
        "go" if arg(1) == "test" => (8, TESTS),
        "make" if arg(1) == "test" => (8, TESTS),
        "tsc" | "make" | "xcodebuild" | "swift" | "go" | "cmake" | "ninja" => (7, BUILD),
        "eslint" | "biome" | "prettier" | "shellcheck" => (7, CHECKS),
        "git" => {
            // `git -C <dir> <verb>`: the verb comes after the folder
            let verb = if arg(1) == "-c" { arg(3) } else { arg(1) };
            match verb {
                "commit" => (6, COMMIT),
                "push" => (6, PUSH),
                "merge" | "rebase" | "cherry-pick" | "pull" => (6, MERGE),
                _ => (3, REPO),
            }
        }
        "curl" | "wget" | "http" | "xh" => (5, HTTP),
        "sqlite3" | "psql" | "mysql" | "duckdb" | "redis-cli" => (5, DATABASE),
        "ssh" | "scp" | "rsync" | "mosh" => (5, REMOTE),
        "node" | "python" | "python3" | "deno" | "ruby" | "perl" | "osascript" | "bash" | "sh" | "zsh" => (4, SCRIPT),
        "grep" | "rg" | "ag" | "ack" | "find" | "fd" | "mdfind" => (4, FILE_SEARCH),
        "cat" | "head" | "tail" | "less" | "bat" | "sed" | "awk" | "wc" | "jq" | "diff" | "file" => (3, READ),
        "ls" | "tree" | "du" | "stat" | "pwd" | "eza" => (2, FOLDER),
        _ => (1, COMMAND),
    };
    Some(found)
}

/// The steps of the turn so far, in words: consecutive equal steps fused («legge 4 file»), at most `max` lines, the most
/// recent last.
pub fn steps(tools: &[String], max: usize) -> Vec<String> {
    let mut runs: Vec<(Phrase, usize)> = Vec::new();
    for t in tools {
        let p = phrase(t);
        match runs.last_mut() {
            Some((last, n)) if *last == p => *n += 1,
            _ => runs.push((p, 1)),
        }
    }
    let skip = runs.len().saturating_sub(max);
    runs.into_iter()
        .skip(skip)
        .map(|(p, n)| match p.many {
            Some(many) if n > 1 => many.replace("{n}", &n.to_string()),
            _ => p.one.to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_commands_are_told_by_what_they_do() {
        assert_eq!(phrase("bash: cd ~/Projects/x && cargo test -p jarvis-channels").one, TESTS.one);
        assert_eq!(phrase("Bash: bun run test:unit").one, TESTS.one);
        assert_eq!(phrase("bash: gh run watch 123 -R armonia/topics-app").one, CI_WAIT.one);
        assert_eq!(phrase("bash: gh pr checks 812 --watch").one, CI_WAIT.one);
        assert_eq!(phrase("bash: ls ~/Projects | grep -i quadra").one, FOLDER.one);
        assert_eq!(phrase("bash: echo ok | tail -3").one, COMMAND.one);
        assert_eq!(phrase("bash: git -C ~/x commit -m 'y'").one, COMMIT.one);
        assert_eq!(phrase("bash:").one, COMMAND.one);
        assert_eq!(phrase("run_command: timeout 60 sqlite3 -readonly db.sqlite 'select 1'").one, DATABASE.one);
    }

    #[test]
    fn named_tools_fall_in_their_family() {
        assert_eq!(phrase("Read: README.md"), READ);
        assert_eq!(phrase("read_file: /tmp/shot.PNG"), IMAGE);
        assert_eq!(phrase("mcp__topics__spawn_agent: review the diff"), SUB_AGENT);
        assert_eq!(phrase("browser_act: click"), BROWSER);
        assert_eq!(phrase("Grep: fn progress_text"), CODE_SEARCH);
        assert_eq!(phrase("nuovo_strumento: x"), OTHER_TOOL);
    }

    #[test]
    fn equal_steps_fuse_and_only_the_last_ones_stay() {
        let tools: Vec<String> = ["Read: a", "Read: b", "Grep: x", "Grep: y", "Edit: a", "Edit: b", "Edit: c", "bash: cargo test", "Read: c"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(steps(&tools, 8), ["legge 2 file", "cerca nel codice", "modifica 3 file", "esegue i test", "legge un file"]);
        assert_eq!(steps(&tools, 4), ["cerca nel codice", "modifica 3 file", "esegue i test", "legge un file"]);
    }
}
