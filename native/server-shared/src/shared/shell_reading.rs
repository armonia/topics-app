//! `shared/shell-reading.ts`: what a shell command does, read from the command
//! itself. No model, no network. The script is split into the programs it runs
//! (`shell_split`), each becomes an act (`shell_programs` for the ones with a
//! grammar of their own) and the act that counts wins. It gives keys and
//! objects, not words: the words are the client's.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::shared::shell_act::{act, act_on, file_name, flag_value, folder_name, is_flag, looks_like_path, named, none, on_files, opaque, operands, re, short, strongest, takes, weight as w, Weighed};
use crate::shared::shell_programs::{database, gh, git, interpreter, media, request, script_by_file, script_by_name, search, tests};
use crate::shared::shell_split::{split_shell, ShellStage, FUNCTION_MARK};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Act {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub what: Option<String>,
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellReading {
    #[serde(flatten)]
    pub act: Act,
    /// The second thing worth saying, when the command does two.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then: Option<Act>,
    /// The machine it runs on, for a command inside `ssh`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

const MAX_DEPTH: usize = 3;
/// How many programs may hand the command to the next one (`xargs xargs …`).
/// Bun's stack takes thousands; a thread of this server must not be asked to.
const MAX_HANDOVERS: usize = 32;

/// Programs that say nothing about the work: they prepare, print or trim.
const SILENT: &str = "cd echo printf export set true false : exit return local declare unset pwd date source . break continue shift read trap test [ [[ ]] type which whoami hostname alias shopt ulimit umask fi esac done } { wait disown pushd popd seq basename dirname readlink realpath uname id tty yes clear mktemp let eval touch chmod chown sort uniq cut tr tee column fold rev paste less more for case function in";
/// Words in front of a program that are not it: the program is what follows.
const PREFIXES: &str = "sudo time nohup exec nice timeout gtimeout caffeinate then do else if elif while until ! command builtin env stdbuf ionice setsid arch";
const PREFIXES_WITH_VALUES: &str = "nice timeout gtimeout caffeinate env stdbuf ionice arch";
/// Programs whose own grammar uses `--`: what follows it is an operand, not a command.
const OWN_DASHES: &str = "git rg grep egrep npm pnpm yarn bun npx bunx cargo rm sed cat ls cp mv mkdir kill pkill pgrep ps node python3 python jq head tail trash diff swift gh playwright vitest wc find curl make tsc bash sh zsh test";

/// The same act for a whole family of programs: what they are for, whatever their words.
const FAMILIES: [(&str, &str, i32); 10] = [
    ("tsc vue-tsc mypy pyright", "types", w::TEST),
    ("eslint biome ruff prettier oxlint stylelint shellcheck swiftlint rustfmt gofmt", "lint", w::TEST),
    ("swiftc gcc clang rustc xcodegen esbuild webpack rollup tsup", "build", w::TEST + 1),
    ("ps pgrep lsof top uptime vm_stat sysctl htop free iostat sample memory_pressure nproc spindump nettop powermetrics", "processes", w::LIST + 4),
    ("kill pkill killall", "kill", w::PROCESS - 8),
    ("journalctl log", "logs", w::READ + 4),
    ("dig ping nslookup nc netstat traceroute networkQuality ifconfig networksetup tailscale", "network", w::READ),
    ("defaults plutil security codesign spctl mdls sw_vers system_profiler pmset ioreg crontab scutil", "system", w::READ),
    ("df", "disk", w::LIST + 6),
    ("sleep", "wait", w::WAIT),
];

const TEST_RUNNERS: &str = "vitest jest pytest mocha ava";
const COMPILED: &str = "cargo go swift dotnet gradle gradlew mvn";
const SEARCHERS: &str = "rg grep egrep fgrep ag ack zgrep ugrep";
const INTERPRETERS: &str = "python python3 node deno ruby perl osascript php";
const PRINTERS: &str = "cat head tail bat nl strings xxd hexdump";

/// How far the reading has gone: scripts inside scripts, and programs handing over.
#[derive(Clone, Copy)]
struct Depth {
    scripts: usize,
    handovers: usize,
}

impl Depth {
    fn deeper(self) -> Depth {
        Depth { scripts: self.scripts + 1, ..self }
    }
}

fn from(words: &[String], at: usize) -> &[String] {
    &words[at.min(words.len())..]
}

fn prefixed(program: &str, rest: &[String]) -> Vec<String> {
    std::iter::once(program.to_string()).chain(rest.iter().cloned()).collect()
}

/// `npm`, `pnpm`, `yarn`, `bun` and the runners that start a package's own program.
fn package_manager(ws: &[String], stage: &ShellStage, depth: Depth) -> Weighed {
    let program = ws[0].as_str();
    let sub = operands(ws, "--cwd -C --filter --dir --prefix -w -p --package --with --python").into_iter().next().unwrap_or_default();
    let rest: &[String] = if sub.is_empty() {
        &[]
    } else {
        ws.iter().skip(1).position(|x| *x == sub).map_or(ws, |at| from(ws, at + 2))
    };
    let run_program = || act_on("run", program, w::RUN);
    if matches!(program, "npx" | "bunx" | "uvx") {
        if sub.is_empty() {
            return run_program();
        }
        // `pkg@1.2.3` runs `pkg`; the `@` of a scope stays.
        let version = sub.rfind('@').filter(|at| *at > 0 && re!(r"^@[0-9A-Za-z_.^~-]+$").is_match(&sub[*at..]));
        return runs(&prefixed(&sub[..version.unwrap_or(sub.len())], rest), stage, depth);
    }
    if matches!(sub.as_str(), "x" | "exec" | "dlx") {
        let inner = if rest.first().is_some_and(|r| r == "--") { &rest[1..] } else { rest };
        return if inner.is_empty() { run_program() } else { runs(inner, stage, depth) };
    }
    let with_blank = prefixed("", rest);
    if re!("^(i|install|add|ci|update|up|upgrade)$").is_match(&sub) {
        let packages = operands(&with_blank, "").into_iter().take(2).collect::<Vec<_>>().join(", ");
        return named("install", Some(&packages), w::INSTALL);
    }
    if matches!(sub.as_str(), "remove" | "rm" | "uninstall" | "un") {
        return act("uninstall", w::INSTALL);
    }
    if matches!(sub.as_str(), "run" | "run-script") {
        let name = operands(&with_blank, "").into_iter().next().unwrap_or_default();
        if name.is_empty() || opaque(&name) {
            return run_program();
        }
        let args = rest.iter().position(|r| *r == name).map_or(rest, |at| &rest[at + 1..]);
        return if looks_like_path(&name) { script_by_file(&name, args) } else { script_by_name(&name, args) };
    }
    if matches!(sub.as_str(), "test" | "t") {
        return tests(&with_blank);
    }
    if sub == "publish" {
        return act("deploy", w::PUBLISH);
    }
    if matches!(sub.as_str(), "view" | "info" | "ls" | "list" | "outdated" | "why" | "audit" | "pm") {
        return act("packages", w::GIT_READ);
    }
    if program == "bun" && (stage.heredoc.is_some() || ws.iter().any(|x| matches!(x.as_str(), "-e" | "-p" | "--eval"))) {
        return interpreter("bun", ws, stage);
    }
    if sub.is_empty() || opaque(&sub) {
        return run_program();
    }
    if looks_like_path(&sub) { script_by_file(&sub, rest) } else { script_by_name(&sub, rest) }
}

fn shell(ws: &[String], stage: &ShellStage, depth: Depth) -> Weighed {
    let files = operands(ws, "");
    if ws.iter().any(|x| x == "-n") {
        return named("inspect", files.first().map(|f| file_name(f)).as_deref(), w::TEST - 4);
    }
    let code = match ws.iter().position(|x| re!(r"^-(?-u:\w)*c$").is_match(x)) {
        Some(at) if at > 0 => ws.get(at + 1).cloned(),
        _ => stage.heredoc.clone(),
    };
    if let Some(code) = code {
        return if depth.scripts < MAX_DEPTH { strongest(&read_acts(&code, depth.deeper())) } else { act("runSome", w::RUN) };
    }
    match files.split_first() {
        Some((file, args)) if !file.is_empty() && !opaque(file) => script_by_file(file, args),
        _ => act("runSome", w::RUN),
    }
}

fn ssh(ws: &[String], stage: &ShellStage, depth: Depth) -> Weighed {
    let rest = operands(ws, "-o -p -i -l -L -R -D -J -F");
    let host = rest.first().filter(|h| !h.is_empty() && !opaque(h)).map(|h| short(&re!(r"^[^\n\r\u{2028}\u{2029}]*@").replace(h, "")));
    let script = Some(from(&rest, 1).join(" ")).filter(|s| !s.is_empty()).or_else(|| stage.heredoc.clone().filter(|h| !h.is_empty()));
    let found = match script {
        Some(script) if depth.scripts < MAX_DEPTH => strongest(&read_acts(&script, depth.deeper())),
        _ => none(),
    };
    if found.weight > w::NOTHING {
        return match host.filter(|h| !h.is_empty()) {
            Some(host) => Weighed { host: Some(host), ..found },
            None => found,
        };
    }
    named("ssh", host.as_deref(), w::REMOTE_READ)
}

/// The programs that move, read or list files, and the few with one rule of their own.
fn plain(program: &str, ws: &[String], stage: &ShellStage, depth: Depth) -> Option<Weighed> {
    let copies = if matches!(program, "scp" | "rsync") { "-o -P -i -l -e -F --exclude --include" } else { "" };
    let ops = operands(ws, copies);
    let op = |i: usize| ops.get(i).map(String::as_str).filter(|o| !o.is_empty());
    let second = ws.get(1).map(String::as_str).unwrap_or("");
    let has = |word: &str| ws.iter().any(|x| x == word);
    let any = |pattern: &regex::Regex| ws.iter().any(|x| pattern.is_match(x));
    let build = || act("build", w::TEST + 1);
    let logs = || act("logs", w::READ + 4);
    let server = || act("startServer", w::RUN + 2);
    let sources = || &ops[..ops.len().saturating_sub(1).max(1).min(ops.len())];
    Some(match program {
        "git" => git(ws),
        "gh" => gh(ws),
        "npm" | "pnpm" | "yarn" | "bun" | "npx" | "bunx" | "uvx" => package_manager(ws, stage, depth),
        "playwright" | "cypress" => match second {
            "install" => act("installSome", w::INSTALL),
            "test" | "run" => tests(from(ws, 1)),
            _ => act("browserScript", w::TEST - 4),
        },
        "vite" | "next" | "astro" => {
            if has("build") {
                build()
            } else if second == "check" {
                act("types", w::TEST)
            } else {
                server()
            }
        }
        "make" | "just" | "task" | "turbo" => match op(0) {
            Some(target) => script_by_name(target, from(&ops, 1)),
            None => build(),
        },
        "xcodebuild" => {
            if ws.iter().any(|x| x.starts_with("test")) { act("testSome", w::TEST) } else { build() }
        }
        "xcrun" => {
            if second == "simctl" { act("simulator", w::RUN) } else { runs(from(ws, 1), stage, depth) }
        }
        "pip" | "pip3" | "uv" | "brew" | "apt" | "apt-get" | "gem" | "pod" => {
            if program == "uv" && op(0) == Some("run") {
                let after = ws.iter().position(|x| x == "run").map_or(ws, |at| &ws[at + 1..]);
                let inner: Vec<String> = after
                    .iter()
                    .enumerate()
                    .filter(|(i, x)| !is_flag(x) && !(*i > 0 && is_flag(&after[i - 1])))
                    .map(|(_, x)| x.clone())
                    .collect();
                return Some(runs(&inner, stage, depth));
            }
            if matches!(op(0), Some("list" | "info" | "search" | "show" | "outdated" | "freeze")) {
                return Some(act("packages", w::GIT_READ));
            }
            let packages = from(&ops, if op(0) == Some("pip") { 2 } else { 1 }).join(", ");
            named("install", Some(&packages), w::INSTALL)
        }
        "wrangler" | "vercel" | "netlify" | "fly" | "flyctl" | "firebase" => {
            if has("deploy") || has("--prod") {
                act("deploy", w::PUBLISH)
            } else {
                match second {
                    "d1" => database(ws, stage),
                    "dev" => server(),
                    "tail" => logs(),
                    _ => act_on("cloud", program, w::REMOTE_READ),
                }
            }
        }
        "bash" | "sh" | "zsh" => shell(ws, stage, depth),
        "ssh" => ssh(ws, stage, depth),
        "scp" | "rsync" | "cp" | "ditto" | "ln" => on_files("copy", sources(), w::EDIT - 14),
        "mv" => on_files("move", sources(), w::EDIT - 8),
        "rm" | "trash" | "rmdir" | "unlink" => on_files("remove", &ops, w::EDIT - 22),
        "mkdir" => on_files("mkdir", &ops, w::LIST - 3),
        "tar" | "zip" | "unzip" | "gzip" | "gunzip" | "zstd" | "xz" => {
            let unpacks = re!("^(un|gun)").is_match(program) || any(re!(r"^-?(?-u:\w)*x(?-u:\w)*$"));
            act(if unpacks { "unpack" } else { "pack" }, w::EDIT - 16)
        }
        "sed" => {
            let in_place = any(re!(r"^-(?-u:\w)*i")) || has("--in-place");
            let args: Vec<String> = operands(ws, "-e -f").into_iter().filter(|a| !a.is_empty()).collect();
            let files = from(&args, if has("-e") { 0 } else { 1 });
            if in_place {
                on_files("edit", files, w::EDIT)
            } else if files.is_empty() {
                none()
            } else {
                on_files("read", files, w::READ)
            }
        }
        "awk" | "gawk" => {
            let args = operands(ws, "-F -v -f");
            let files = from(&args, 1);
            if files.is_empty() { none() } else { on_files("read", files, w::READ - 1) }
        }
        "jq" | "yq" => {
            let args = operands(ws, "--arg --argjson -f");
            let files = from(&args, if has("-f") { 0 } else { 1 });
            if files.is_empty() {
                none()
            } else {
                let paths: Vec<String> = files.iter().filter(|f| looks_like_path(f)).cloned().collect();
                on_files("read", &paths, w::READ + 1)
            }
        }
        "ls" | "tree" | "eza" | "stat" | "file" | "du" => {
            let key = match program {
                "du" => "size",
                "stat" | "file" => "inspect",
                _ => "list",
            };
            let place = operands(ws, "-f -c -I -L").into_iter().find(|p| folder_name(p).is_some_and(|n| !n.is_empty()));
            let shown = place.and_then(|p| if re!(r"\.(?-u:\w){1,5}$").is_match(&p) && !opaque(&p) { Some(file_name(&p)) } else { folder_name(&p) });
            named(key, shown.as_deref(), w::LIST)
        }
        "find" | "fd" | "mdfind" | "locate" => {
            let pattern = flag_value(ws, &["-name", "-iname", "-path"]).or_else(|| if program == "find" { None } else { ops.first().cloned() });
            match pattern.filter(|p| !p.is_empty() && !p.contains(['$', '`'])) {
                Some(pattern) => act_on("find", short(&pattern), w::SEARCH - 8),
                None => {
                    let folder = if program == "find" && !second.is_empty() { folder_name(second) } else { None };
                    named("list", folder.as_deref(), w::SEARCH - 10)
                }
            }
        }
        "diff" | "cmp" | "comm" | "shasum" | "md5" | "md5sum" | "sha256sum" => on_files("compare", &ops, w::READ + 2),
        "wc" => {
            if ops.is_empty() { none() } else { on_files("count", &ops, w::LIST + 1) }
        }
        "curl" | "wget" | "http" | "xh" => request(ws),
        "sqlite3" | "psql" | "mysql" | "duckdb" => database(ws, stage),
        "launchctl" | "systemctl" | "service" => {
            if re!("start|stop|restart|kick|boot|load|enable|disable").is_match(second) {
                act("service", w::PROCESS)
            } else {
                act("serviceRead", w::READ)
            }
        }
        "docker" | "docker-compose" | "podman" | "kubectl" => {
            if second == "logs" { logs() } else { act("docker", w::RUN) }
        }
        "ffmpeg" | "ffprobe" | "magick" | "convert" | "identify" | "sips" | "cwebp" | "rsvg-convert" | "montage" => media(ws),
        "pdftotext" | "pdftoppm" | "pdfinfo" | "textutil" | "pandoc" => {
            let file = operands(ws, "-r -f -l -o -scale-to").into_iter().next();
            named("document", file.map(|f| file_name(&f)).as_deref(), w::REQUEST)
        }
        "open" => named("open", op(0).map(file_name).as_deref(), w::RUN),
        "xargs" => match operands(ws, "-n -I -P -L -s -d").into_iter().next().filter(|i| !i.is_empty()) {
            Some(inner) => ws.iter().position(|x| *x == inner).map_or_else(none, |at| runs(&ws[at..], stage, depth)),
            None => none(),
        },
        _ => return None,
    })
}

/// One program with its words, as an act.
fn runs(input: &[String], stage: &ShellStage, depth: Depth) -> Weighed {
    if depth.handovers >= MAX_HANDOVERS {
        return act("runSome", w::SEARCH);
    }
    let depth = Depth { handovers: depth.handovers + 1, ..depth };
    let mut ws = input;
    // `VAR=x`, `sudo`, `timeout 60`, `nice -n 10`, `do`, `then`: the program is what follows.
    while let Some(first) = ws.first() {
        if re!(r"^[A-Za-z_][0-9A-Za-z_]*\+?=").is_match(first) {
            ws = &ws[1..];
            continue;
        }
        if !takes(PREFIXES, first) {
            break;
        }
        ws = &ws[1..];
        if takes(PREFIXES_WITH_VALUES, first) {
            while ws.first().is_some_and(|x| !x.is_empty() && (is_flag(x) || re!(r"^(?-u:\d)+(\.(?-u:\d)+)?[smh]?$").is_match(x))) {
                ws = &ws[1..];
            }
        }
    }
    let Some(first) = ws.first() else { return none() };
    let name = file_name(first);
    let program = re!(r"^(python|node|ruby)3?\.(?-u:\d)+$").replace(&name, "$1").into_owned();
    let program = program.as_str();
    // `tool --flag -- command`: a wrapper runs the command, and only what it runs says what for.
    if let Some(dashes) = ws.iter().position(|x| x == "--") {
        if dashes > 0 && dashes < ws.len() - 1 && !takes(OWN_DASHES, program) && depth.scripts < MAX_DEPTH {
            let inner = &ws[dashes + 1..];
            return if inner.len() == 1 {
                strongest(&read_acts(&inner[0], depth.deeper()))
            } else {
                strongest(&[runs(inner, stage, depth.deeper())])
            };
        }
    }
    if takes(SILENT, program) {
        return none();
    }
    if ws.len() <= 4 && ws.iter().any(|x| x == "--help" || (x == "-h" && ws.len() == 2)) {
        return act_on("help", short(program), w::READ + 6);
    }
    let ws = prefixed(program, &ws[1..]);
    let ws = ws.as_slice();
    if takes(SEARCHERS, program) {
        return search(ws, 1);
    }
    if takes(TEST_RUNNERS, program) {
        return tests(ws);
    }
    if takes(PRINTERS, program) {
        if let Some(target) = stage.writes_to.as_deref().filter(|t| program == "cat" && !t.is_empty()) {
            return named("write", Some(&file_name(target)), w::EDIT);
        }
        let files = operands(ws, "-n -c -l -s");
        if files.is_empty() {
            return none();
        }
        if program == "tail" && ws.iter().any(|x| re!(r"^-(?-u:\w)*[fF]$").is_match(x)) {
            return act("logs", w::READ + 4);
        }
        return on_files("read", &files, w::READ);
    }
    if takes(COMPILED, program) {
        let sub = operands(ws, "").into_iter().next().unwrap_or_default();
        return match sub.as_str() {
            "test" | "nextest" | "t" => tests(from(ws, 1)),
            "build" | "b" | "install" => act("build", w::TEST + 1),
            "check" | "clippy" | "vet" => act("types", w::TEST),
            "fmt" => act("lint", w::TEST),
            _ if program == "swift" => interpreter("swift", ws, stage),
            _ => act_on("run", short(&format!("{program} {sub}")), w::RUN),
        };
    }
    if takes(INTERPRETERS, program) {
        return interpreter(program, ws, stage);
    }
    if let Some((_, key, weight)) = FAMILIES.iter().find(|(names, _, _)| takes(names, program)) {
        return act(*key, *weight);
    }
    if let Some(known) = plain(program, ws, stage, depth) {
        return known;
    }
    if opaque(program) {
        return act("runSome", w::SEARCH);
    }
    if re!(r"\.(?-u:\w){1,5}$").is_match(program) {
        return script_by_file(program, &ws[1..]);
    }
    if !re!(r"^[0-9A-Za-z_.+:@-]+$").is_match(program) {
        return none();
    }
    let sub = ws.get(1).filter(|s| re!(r"^[a-z][0-9A-Za-z_:-]{1,24}$").is_match(s)).map(|s| format!(" {s}")).unwrap_or_default();
    act_on("run", short(&format!("{program}{sub}")), w::RUN - 4)
}

/// Every act of a script, with the variables it set read into the words that use them.
fn read_acts(script: &str, depth: Depth) -> Vec<Weighed> {
    let mut variables: HashMap<String, String> = HashMap::new();
    let stages = split_shell(script);
    let functions: HashSet<&str> = stages.iter().filter_map(|s| s.words.first()?.strip_prefix(FUNCTION_MARK)).collect();
    let mut acts: Vec<Weighed> = Vec::new();
    let mut looping = false;
    for (i, stage) in stages.iter().enumerate() {
        let head = stage.words.first().map_or("", String::as_str);
        if head.starts_with(FUNCTION_MARK) || functions.contains(head) {
            continue;
        }
        // `D="sqlite3 -readonly x.db"; $D "select …"`: a word that is only a variable is as many words as it holds.
        let ws: Vec<String> = stage.words.iter().flat_map(|word| words_of(word, &variables)).collect();
        if ws.first().is_some_and(|x| matches!(x.as_str(), "while" | "until" | "for")) {
            looping = true;
        }
        for word in &ws {
            let Some(assign) = re!(r"^([A-Za-z_][0-9A-Za-z_]*)=([^$`]+)$").captures(word) else { break };
            variables.insert(assign[1].to_string(), assign[2].to_string());
        }
        let found = runs(&ws, stage, depth);
        if i > 0 && stages[i - 1].piped {
            if let Some(before) = acts.last_mut() {
                // `cat f | grep x`, `sed -n 1,9p f | rg x`: one search, in that file.
                if found.key == "search" && before.key == "read" {
                    *before = Weighed { key: "searchIn".into(), what: found.what, place: before.what.take(), host: None, weight: w::SEARCH };
                    continue;
                }
                // Anything lighter at the end of a pipe only trims what the first program said.
                if found.weight <= w::QUERY && found.key != "dbRead" {
                    continue;
                }
            }
        }
        if found.weight > w::NOTHING {
            acts.push(found);
            continue;
        }
        if let Some(target) = stage.writes_to.as_deref().filter(|t| !t.is_empty() && !opaque(t)) {
            if ws.first().map_or("", String::as_str).is_empty() || matches!(ws[0].as_str(), "printf" | "echo") {
                acts.push(named("write", Some(&file_name(target)), if stage.heredoc.is_some() { w::EDIT } else { w::LIST }));
            }
        }
    }
    // A loop that sleeps is a wait, whatever it polls with.
    if looping && acts.iter().any(|a| a.key == "wait") {
        let others: Vec<Weighed> = acts.iter().filter(|a| a.key != "wait").cloned().collect();
        if strongest(&others).weight < w::EDIT - 14 {
            return vec![act("waitFor", w::REQUEST + 1)];
        }
    }
    acts
}

fn words_of(word: &str, variables: &HashMap<String, String>) -> Vec<String> {
    if !word.contains('$') {
        return vec![word.to_string()];
    }
    let value = re!(r"\$\{?([A-Za-z_][0-9A-Za-z_]*)\}?")
        .replace_all(word, |c: &regex::Captures| variables.get(&c[1]).cloned().unwrap_or_else(|| c[0].to_string()))
        .into_owned();
    if re!(r"^\$((?-u:\w)+|\{(?-u:\w)+\}|\(echo \$(?-u:\w)+\))$").is_match(word) && value.contains(' ') {
        let inner = re!(r"^\$\(echo ([^\n\r\u{2028}\u{2029}]*)\)$").replace(&value, "$1");
        return re!(r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+").split(&inner).map(str::to_string).collect();
    }
    vec![value]
}

/// The verb without the shape of its object: `readMore` and `read` are the same thing said twice.
/// Looking at a PR and at its checks is one thing to say, not two.
fn verb(key: &str) -> &str {
    if re!("^(pr(Checks|View|List|Diff)|ciRuns|ciLog|githubRead)").is_match(key) {
        return "github";
    }
    ["Some", "More", "In", "Named"].iter().find_map(|end| key.strip_suffix(end)).unwrap_or(key)
}

/// Which of the two is said first: what the reader gets out of it.
fn said_first(best: &Weighed, other: &Weighed) -> bool {
    if best.key.starts_with("push") && other.key == "commit" {
        return true;
    }
    let clarity = |key: &str| {
        if key == "run" || key == "runSome" {
            0
        } else if key.starts_with("db") {
            1
        } else {
            2
        }
    };
    let plumbing = re!("^(copy|move|remove|mkdir|unpack|pack|kill|gitAdd|gitFetch|install|wait)");
    other.weight >= w::REMOTE_READ && !plumbing.is_match(&other.key) && clarity(&other.key) > clarity(&best.key)
}

/// The command as one act, and the second one when it does two; `None` when nothing in it can be read.
pub fn read_shell(command: &str) -> Option<ShellReading> {
    let acts = read_acts(command, Depth { scripts: 0, handovers: 0 });
    let best = strongest(&acts);
    if best.weight == w::NOTHING {
        return None;
    }
    // Staging is part of saving.
    let others: Vec<Weighed> = acts.iter().filter(|a| verb(&a.key) != verb(&best.key) && !(a.key == "gitAdd" && best.key.starts_with("commit"))).cloned().collect();
    let other = strongest(&others);
    let act_of = |w: &Weighed| Act { key: w.key.clone(), what: w.what.clone(), place: w.place.clone() };
    let mut said = ShellReading { act: act_of(&best), then: None, host: best.host.clone() };
    if other.weight < w::SEARCH || best.weight < w::SEARCH {
        return Some(said);
    }
    let then = act_of(&other);
    let filled = |s: &Option<String>| s.as_deref().is_some_and(|v| !v.is_empty());
    // Two things done to the same file read as one sentence, or as the one that counts.
    if filled(&then.what) && then.what == said.act.what {
        match (said.act.key.as_str(), then.key.as_str()) {
            ("write", "run") => said.act.key = "writeRun".into(),
            ("test", "edit" | "write") => said.act.key = "editTest".into(),
            _ => {}
        }
        return Some(said);
    }
    // A look inside the file it has just changed adds nothing.
    if filled(&then.place) && then.place == said.act.what {
        return Some(said);
    }
    if !said_first(&best, &other) {
        said.then = Some(then);
        return Some(said);
    }
    Some(ShellReading { act: then, then: Some(said.act), host: said.host })
}

#[cfg(test)]
#[path = "shell_reading_tests.rs"]
mod tests_of_reading;
