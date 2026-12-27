//! `shared/shell-programs.ts`: what the programs with a grammar of their own do
//! with their words. One function per family, each from the words of the command
//! to a weighed act (`shell_act`).

use crate::shared::shell_act::{act, act_on, file_name, flag_value, folder_name, is_flag, looks_like_path, named, on_files, opaque, operands, re, readable_pattern, short, takes, weight as w, Weighed};
use crate::shared::shell_split::ShellStage;
use crate::shared::views_util::utf16_head;

const SEARCH_FLAGS: &str = "-e -f -A -B -C -m -g --glob -t --type --include --exclude --exclude-dir -M --max-count -d -T -r --replace --sort";

fn any(words: &[String], pattern: &regex::Regex) -> bool {
    words.iter().any(|word| pattern.is_match(word))
}

/// `words[from]` is the first word after the program (`grep x`, `git grep x`).
pub(crate) fn search(words: &[String], from: usize) -> Weighed {
    let recursive = any(words, re!(r"^-(?-u:\w)*[rR]"));
    let mut args = vec![words[0].clone()];
    args.extend_from_slice(&words[from.min(words.len())..]);
    let explicit = flag_value(&args, &["-e", "--regexp"]);
    // For ripgrep `-r` replaces, for grep it is the recursion: it never takes the pattern away.
    if recursive {
        args.retain(|word| word != "-r" && word != "-R");
    }
    let mut rest = operands(&args, SEARCH_FLAGS);
    let pattern = explicit.or_else(|| (!rest.is_empty()).then(|| rest.remove(0)));
    let some = || act("searchSome", w::SEARCH);
    let Some(pattern) = pattern.filter(|p| !p.is_empty()) else { return some() };
    if opaque(&utf16_head(&pattern, 1)) && !re!(r"(?-u:\w)").is_match(&pattern) {
        return some();
    }
    let what = short(&readable_pattern(&pattern));
    // `grep -v` shows a file without some lines: that is reading it.
    if any(words, re!("^-[a-zA-Z]*v[a-zA-Z]*$")) && !rest.is_empty() {
        return on_files("read", &rest, w::READ);
    }
    if what.is_empty() {
        return some();
    }
    let place = rest.iter().find(|p| {
        !p.starts_with(':') && !p.starts_with("/dev/") && folder_name(p).is_some() && !re!(r"^(HEAD|origin/(?-u:\w)+|[0-9a-f]{7,40})$").is_match(p)
    });
    let Some(place) = place else { return act_on("search", what, w::SEARCH) };
    let shown = if re!(r"\.(?-u:\w){1,6}$").is_match(place) && !opaque(place) { Some(short(&file_name(place))) } else { folder_name(place) };
    Weighed { place: shown, ..act_on("searchIn", what, w::SEARCH) }
}

const GIT_FLAGS: &str = "-C -c --git-dir --work-tree";

pub(crate) fn git(words: &[String]) -> Weighed {
    let mut i = 1;
    while i < words.len() && is_flag(&words[i]) {
        i += if takes(GIT_FLAGS, &words[i]) { 2 } else { 1 };
    }
    let sub = words.get(i).map_or("", String::as_str);
    let rest: &[String] = &words[i.min(words.len())..];
    let ops = operands(rest, "-m -F -n --format -S -G --author --since -L -U -b -B");
    let paths: Vec<String> = match rest.iter().position(|r| r == "--") {
        Some(at) => rest[at + 1..].iter().filter(|p| !p.starts_with(':')).cloned().collect(),
        None => Vec::new(),
    };
    let last = ops.iter().rev().find(|o| *o != "origin").map(|o| o.strip_prefix("origin/").unwrap_or(o).to_string());
    // A bare hash says nothing to a reader: the act alone does.
    let reference = last.filter(|l| !re!("^[0-9a-f]{7,40}$").is_match(l));
    let verb = rest.get(1).map_or("", String::as_str);
    match sub {
        "commit" => {
            let message = flag_value(rest, &["-m", "--message", "-qm", "-am", "-aqm", "-qam"]);
            named("commit", message.as_deref().and_then(|m| m.split('\n').next()), w::COMMIT)
        }
        "push" => {
            let branch = reference.as_deref().filter(|r| *r != "HEAD").map(|r| {
                let tail = r.rsplit(':').next().unwrap_or(r);
                tail.strip_prefix("refs/heads/").unwrap_or(tail)
            });
            named("push", branch, w::PUBLISH)
        }
        "merge" | "pull" | "rebase" => {
            if rest.iter().any(|r| r == "--abort") {
                act("gitUndo", w::EDIT)
            } else {
                named("gitMerge", reference.as_deref(), w::COMMIT - 1)
            }
        }
        "merge-tree" => act("gitTryMerge", w::TEST - 2),
        "cherry-pick" => act("gitPick", w::COMMIT - 1),
        "revert" => act("gitRevert", w::COMMIT - 1),
        "add" => act("gitAdd", w::EDIT - 20),
        "apply" | "am" => act("gitApply", w::EDIT),
        "fetch" => act("gitFetch", w::GIT_READ - 14),
        "clone" => {
            let name = ops.first().map(|o| file_name(o));
            named("gitClone", name.as_deref().map(|n| n.strip_suffix(".git").unwrap_or(n)), w::INSTALL)
        }
        "restore" => on_files("gitRestore", if paths.is_empty() { &ops } else { &paths }, w::EDIT - 6),
        "checkout" | "switch" => {
            let file = reference.clone().filter(|r| re!(r"\.(?-u:\w){1,5}$").is_match(r) && r.contains('/'));
            if !paths.is_empty() {
                on_files("gitRestore", &paths, w::EDIT - 6)
            } else if let Some(file) = file {
                on_files("gitRestore", &[file], w::EDIT - 6)
            } else {
                named("gitSwitch", flag_value(rest, &["-b", "-B", "-c"]).or(reference).as_deref(), w::EDIT - 8)
            }
        }
        "stash" => act("gitStash", w::EDIT - 10),
        "reset" | "clean" => act("gitUndo", w::EDIT - 10),
        "worktree" => match verb {
            "add" => act("worktreeAdd", w::INSTALL),
            "list" => act("worktreeList", w::GIT_READ),
            _ => act("worktreeRemove", w::EDIT - 12),
        },
        "grep" => search(words, i + 1),
        "diff" | "range-diff" | "diff-tree" if paths.is_empty() => act("gitDiffSome", w::GIT_READ + 3),
        "diff" | "range-diff" | "diff-tree" => on_files("gitDiff", &paths, w::GIT_READ + 3),
        "log" | "shortlog" | "reflog" | "rev-list" if paths.is_empty() => act("gitLogSome", w::GIT_READ),
        "log" | "shortlog" | "reflog" | "rev-list" => on_files("gitLog", &paths, w::GIT_READ),
        "blame" => on_files("gitLog", &ops, w::GIT_READ),
        "show" => {
            let file = ops.iter().find(|o| re!(r"^[^:]*:[^\n\r\u{2028}\u{2029}]").is_match(o)).map(|o| re!("^[^:]*:").replace(o, "").into_owned());
            match file.filter(|f| !f.is_empty() && !opaque(f)) {
                Some(file) => act_on("read", short(&file_name(&file)), w::READ + 1),
                None => act("gitShow", w::GIT_READ + 1),
            }
        }
        "status" => act("gitStatus", w::GIT_READ - 4),
        "branch" => {
            if any(rest, re!("^-[dD]$")) {
                act("gitBranchDelete", w::EDIT - 12)
            } else {
                act("gitBranches", w::GIT_READ - 6)
            }
        }
        "ls-files" | "ls-tree" | "cat-file" => act("listRepo", w::LIST),
        _ => act("gitSome", w::GIT_READ - 12),
    }
}

const GH_FLAGS: &str = "-R --repo -q --jq --json -t --template -b --body -F --body-file --title -B --base -H --head -L --limit -s --state -w --workflow -f -X --method --job --ref -e -S --search --author -l --label";

pub(crate) fn gh(words: &[String]) -> Weighed {
    let ops = operands(words, GH_FLAGS);
    let part = |i: usize| ops.get(i).map(String::as_str);
    let (area, verb, third) = (part(0).unwrap_or(""), part(1), part(2));
    let n = third.filter(|t| re!(r"^(?-u:\d)+$").is_match(t));
    match area {
        "pr" => match verb {
            Some("create") => act("prCreate", w::PUBLISH),
            Some("merge") => named("prMerge", n, w::PUBLISH),
            Some("checks") => named("prChecks", n, w::REMOTE_READ + 1),
            Some("diff") => named("prDiff", n, w::REMOTE_READ),
            Some("comment" | "review") => named("prComment", n, w::EDIT),
            Some("edit" | "ready" | "close" | "reopen") => named("prEdit", n, w::EDIT),
            Some("list") => act("prList", w::REMOTE_READ - 2),
            _ => named("prView", n, w::REMOTE_READ),
        },
        "run" | "workflow" => match verb {
            Some("rerun") => act("ciRerun", w::EDIT),
            Some("cancel") => act("ciCancel", w::EDIT),
            Some("run") if area == "workflow" => act("ciStart", w::EDIT),
            _ => act(if words.iter().any(|x| x.starts_with("--log")) { "ciLog" } else { "ciRuns" }, w::REMOTE_READ),
        },
        "issue" => match verb {
            Some("create") => act("issueCreate", w::PUBLISH),
            Some("comment") => act("issueComment", w::EDIT),
            _ => act("issueRead", w::REMOTE_READ),
        },
        "release" => act("releaseRead", w::REMOTE_READ),
        "search" if third.is_some_and(|t| !t.is_empty()) => {
            Weighed { place: Some("GitHub".into()), ..act_on("searchIn", short(third.unwrap_or("")), w::SEARCH) }
        }
        "api" => {
            let path = verb.unwrap_or("");
            let writes = re!("(?i-u)^(POST|PUT|PATCH|DELETE)$").is_match(&flag_value(words, &["-X", "--method"]).unwrap_or_default());
            let pull = re!(r"/(?:pulls|issues)/((?-u:\d)+)").captures(path).map(|c| c[1].to_string());
            if re!(r"/logs((?-u:\b)|$)").is_match(path) {
                return act("ciLog", w::REMOTE_READ);
            }
            if re!(r"/(actions|check-runs)(?-u:\b)").is_match(path) {
                return if writes { act("ciRerun", w::EDIT) } else { act("ciRuns", w::REMOTE_READ) };
            }
            match pull {
                Some(pull) if !writes => act_on("prView", pull, w::REMOTE_READ),
                _ if writes => act("githubWrite", w::EDIT),
                _ => act("githubRead", w::REMOTE_READ),
            }
        }
        _ => act("githubRead", w::REMOTE_READ - 6),
    }
}

fn testy() -> &'static regex::Regex {
    re!("(?i-u)(^|[/.:_-])(tests?|e2e|spec|unit|check)([/.:_-]|$)")
}

/// What a package script's own name says it does: `test:e2e`, `build`, `typecheck`.
pub(crate) fn script_by_name(name: &str, args: &[String]) -> Weighed {
    let files: Vec<String> = args.iter().filter(|a| !is_flag(a) && !opaque(a) && looks_like_path(a)).cloned().collect();
    if re!(r"(?i-u)(^|:)(type-?check|tsc|types)\b").is_match(name) {
        return act("types", w::TEST);
    }
    if re!("(?i-u)lint|format|fmt|prettier").is_match(name) {
        return act("lint", w::TEST);
    }
    if re!("(?i-u)(^|:)build").is_match(name) {
        return act("build", w::TEST + 1);
    }
    if re!(r"(?i-u)^(dev|start|serve|preview)\b").is_match(name) {
        return act("startServer", w::RUN + 2);
    }
    if re!("(?i-u)deploy|publish").is_match(name) {
        return act("deploy", w::PUBLISH);
    }
    if re!("(?i-u)^(test|e2e|unit)").is_match(name) {
        return if files.is_empty() { act("testSome", w::TEST) } else { on_files("test", &files, w::TEST) };
    }
    if testy().is_match(name) || re!(r"^gates?(?-u:\b)").is_match(name) {
        return act_on("check", short(name), w::TEST);
    }
    let word = args.iter().find(|a| re!(r"(?i-u)^[a-z][0-9a-z_:-]{1,20}$").is_match(a));
    let shown = [Some(name), word.map(String::as_str)].into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ");
    act_on("run", short(&shown), w::RUN)
}

/// A script by file name: a test file is a test, `check-names.ts` is a check.
pub(crate) fn script_by_file(path: &str, args: &[String]) -> Weighed {
    let name = file_name(path);
    if re!(r"\.(test|spec)\.(?-u:\w)+$|^test_|_test\.(?-u:\w)+$").is_match(&name) {
        return act_on("test", short(&name), w::TEST);
    }
    if re!("^(check|verify|lint)[-_.]").is_match(&name) {
        return act_on("check", short(&name), w::TEST - 2);
    }
    // `job.sh start`: the word after it is part of what is run.
    let word = args.iter().find(|a| re!(r"(?i-u)^[a-z][0-9a-z_:-]{1,20}$").is_match(a));
    let shown = match word {
        Some(word) => format!("{name} {word}"),
        None => name,
    };
    act_on("run", short(&shown), w::RUN)
}

const TEST_FLAGS: &str = "-t --grep -g --project --workers --reporter -c --config --timeout --retries --filter -k -m --testNamePattern -n --maxWorkers --preload --shard --output --repeat-each --max-failures -j";

pub(crate) fn tests(words: &[String]) -> Weighed {
    let files: Vec<String> = operands(words, TEST_FLAGS)
        .into_iter()
        .filter(|x| !opaque(x) && (looks_like_path(x) || testy().is_match(x)) && x != "test" && x != "run")
        .collect();
    if !files.is_empty() {
        return on_files("test", &files, w::TEST);
    }
    let only = flag_value(words, &["-t", "--grep", "-g", "--filter", "-k", "--testNamePattern"]);
    let what = only.filter(|o| !o.is_empty() && !opaque(o)).map(|o| readable_pattern(&o)).unwrap_or_default();
    if what.is_empty() { act("testSome", w::TEST) } else { act_on("testNamed", short(&what), w::TEST) }
}

fn image(name: &str) -> bool {
    re!(r"(?i-u)\.(png|jpe?g|webp|gif|heic|svg|tiff?|avif)$").is_match(name)
}
fn video(name: &str) -> bool {
    re!(r"(?i-u)\.(mp4|mov|webm|mkv|m4v|avi)$").is_match(name)
}
fn audio(name: &str) -> bool {
    re!(r"(?i-u)\.(mp3|wav|m4a|aac|ogg|flac)$").is_match(name)
}

/// The code an interpreter gets inline: whether it changes files, and which one it is about.
fn inline_code(code: &str, language: &str) -> Weighed {
    if re!(r"chromium|webkit\.launch|playwright|puppeteer|page\.goto").is_match(code) {
        return act("browserScript", w::TEST - 4);
    }
    let in_code = re!(
        r#"['"`]([^'"`\n]{0,160}?[0-9A-Za-z_.@+-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|swift|css|html|md|jsonl?|sql|sh|ya?ml|toml|db|sqlite|log|txt|csv|png|jpe?g|webp|gif|mp4|pdf|xlsx?|astro|vue|svelte|kt|cpp|glsl|wgsl|ps1|vtt|srt))['"`]"#
    );
    let files: Vec<String> = in_code.captures_iter(code).map(|c| c[1].to_string()).filter(|f| !opaque(f)).collect();
    let writes = re!(r"\.write\(|write_text|write_bytes|writeFile|Bun\.write|\.save\(|savefig").is_match(code);
    if let Some(picture) = files.iter().rfind(|f| image(f)) {
        if re!(r"(?-u:\b)Image(?-u:\b)|cv2|sharp|\.save\(").is_match(code) {
            return act_on("image", short(&file_name(picture)), w::MEDIA);
        }
    }
    if writes {
        let mut names: Vec<String> = Vec::new();
        for name in files.iter().map(|f| file_name(f)) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        return on_files("edit", &names, w::EDIT);
    }
    if let Some(first) = files.first() {
        return act_on("analyse", short(&file_name(first)), w::QUERY);
    }
    if re!(r"urlopen|requests\.|fetch\(").is_match(code) {
        return act("requestSome", w::REQUEST);
    }
    act_on("compute", language, w::SEARCH + 2)
}

fn language_of(program: &str) -> &str {
    match program {
        "python" | "python3" => "Python",
        "node" => "Node",
        "bun" => "Bun",
        "deno" => "Deno",
        "ruby" => "Ruby",
        "perl" => "Perl",
        "osascript" => "AppleScript",
        "swift" => "Swift",
        "php" => "PHP",
        other => other,
    }
}

pub(crate) fn interpreter(program: &str, words: &[String], stage: &ShellStage) -> Weighed {
    let language = language_of(program);
    if program == "perl" && any(words, re!(r"^-(?-u:\w)*i")) {
        let ops = operands(words, "-e -pe -ne");
        let skip = if any(words, re!(r"^-(?-u:\w)*e$")) { 0 } else { 1 };
        return on_files("edit", &ops[skip.min(ops.len())..], w::EDIT);
    }
    if words.iter().any(|x| x == "--test") {
        return tests(words);
    }
    if let Some(code) = flag_value(words, &["-c", "-e", "--eval", "-p"]).or_else(|| stage.heredoc.clone()) {
        return inline_code(&code, language);
    }
    if let Some(module) = flag_value(words, &["-m"]).filter(|m| !m.is_empty()) {
        if re!("pytest|unittest").is_match(&module) {
            let at = words.iter().position(|x| *x == module).unwrap_or(0);
            return tests(&words[at..]);
        }
        return match module.as_str() {
            "http.server" => act("startServer", w::RUN + 2),
            "venv" | "pip" => act("installSome", w::INSTALL),
            _ => act_on("run", short(&module), w::RUN),
        };
    }
    let ops = operands(words, "-W -X --env-file -r --import --loader --config");
    match ops.split_first() {
        Some((file, args)) if !file.is_empty() && !opaque(file) => script_by_file(file, args),
        _ => act_on("compute", language, w::SEARCH + 2),
    }
}

const REQUEST_FLAGS: &str = "-H -X -d -o -m -w -u -A -b -c -F -T --data --data-raw --data-binary --max-time --connect-timeout --retry -e --resolve --request --header --output -O";

pub(crate) fn request(words: &[String]) -> Weighed {
    let url = words.iter().skip(1).find(|x| re!("^https?://").is_match(x)).cloned().or_else(|| operands(words, REQUEST_FLAGS).into_iter().next());
    let method = flag_value(words, &["-X", "--request"]).map(|m| m.to_uppercase()).filter(|m| !m.is_empty());
    let sends = match method {
        Some(method) => method != "GET" && method != "HEAD",
        None => any(words, re!(r"^(-d|--data[^\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*|-F|--json)$")),
    };
    let saved = flag_value(words, &["-o", "--output"]);
    let weight = if sends { w::EDIT - 14 } else { w::REQUEST };
    let some = |sends: bool| act(if sends { "sendSome" } else { "requestSome" }, weight);
    let Some(url) = url.filter(|u| !opaque(&utf16_head(u, 10))) else { return some(sends) };
    let Some(at) = re!(r"^(?:https?://)?([0-9A-Za-z_.-]+)(?::((?-u:\d)+))?").captures(&url) else { return some(sends) };
    let name = &at[1];
    if matches!(name, "localhost" | "127.0.0.1" | "0.0.0.0") {
        return match at.get(2) {
            Some(port) => act_on(if sends { "sendLocal" } else { "requestLocal" }, port.as_str(), weight),
            None => some(sends),
        };
    }
    let host = name.strip_prefix("www.").unwrap_or(name);
    let downloads = saved.is_some_and(|s| !s.is_empty() && !s.starts_with("/dev/")) || any(words, re!(r"^-(?-u:\w)*O$"));
    if !sends && downloads {
        return act_on("download", short(host), w::REQUEST + 4);
    }
    act_on(if sends { "send" } else { "request" }, short(host), weight)
}

pub(crate) fn database(words: &[String], stage: &ShellStage) -> Weighed {
    let mut parts: Vec<&str> = words.iter().skip(1).map(String::as_str).collect();
    parts.push(stage.heredoc.as_deref().unwrap_or(""));
    let sql = parts.join(" ");
    let writes = re!(r#"(?-u:\b)(?:(?i-u:insert)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:into)|(?i-u:update)|(?i-u:delete)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:from)|(?i-u:alter)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:table)|(?i-u:create)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:table)|(?i-u:drop)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:table))[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+["'`]?([0-9A-Za-z_]+)"#);
    if let Some(found) = writes.captures(&sql) {
        let at = found.get(0).map_or(0, |m| m.start());
        if !re!(r"(?i-u)\bselect\b").is_match(&sql[..at]) {
            return act_on("dbWrite", &found[1], w::EDIT);
        }
    }
    let table = re!(r#"(?-u:\b)(?i-u:from)[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+["'`]?([0-9A-Za-z_]+)"#)
        .captures_iter(&sql)
        .map(|c| c[1].to_string())
        .find(|t| !re!(r"(?i-u)^(json_each|json_tree|pragma[0-9a-z_]*|sqlite_master|select)$").is_match(t));
    named("dbRead", table.as_deref(), w::QUERY)
}

pub(crate) fn media(words: &[String]) -> Weighed {
    let last = words.iter().skip(1).rfind(|x| image(x) || video(x) || audio(x));
    if words[0] == "ffprobe" || words[0] == "identify" {
        return named("mediaRead", last.map(|l| file_name(l)).as_deref(), w::READ + 2);
    }
    let key = match last {
        Some(last) if video(last) => "video",
        Some(last) if audio(last) => "audio",
        _ => "image",
    };
    named(key, last.filter(|l| !opaque(l)).map(|l| file_name(l)).as_deref(), w::MEDIA)
}
