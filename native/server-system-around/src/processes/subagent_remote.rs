//! `lib/subagent-remote-decision.ts` and `subagent-remote-run.ts`.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::browser_words::{read_browser_words, BROWSER_WORK};
use super::ports::NodeClientPort;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteSpawnRequest {
    pub runtime: Option<String>,
    pub is_git_repo: bool,
    pub mac_only_resource: Option<String>,
    /// The text of the prompt the resource was read from, quoted in the reason.
    pub mac_only_word: Option<String>,
    pub machine: Option<String>,
    pub local_place: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RemoteSpawnDecision {
    pub remote: bool,
    pub reason: String,
}

fn resource_label(resource: &str) -> &str {
    match resource {
        "macos" => "macOS itself",
        "browser" => "a live browser pane",
        "session" => "a live session",
        "jarvis" => "Jarvis, which only runs here",
        "gh" => "the GitHub CLI's login, a local credential no node is known to share",
        _ => "undefined",
    }
}

/// Whether a `spawn_agent` child may run on a paired node, and why.
pub fn decide_remote_spawn(request: &RemoteSpawnRequest) -> RemoteSpawnDecision {
    let decision = |remote, reason: String| RemoteSpawnDecision { remote, reason };
    if request.runtime.as_deref() == Some("claude-code") {
        return decision(false, "runtime \"claude-code\" opens a PTY on this machine: no CLI road on a node yet".into());
    }
    if request.machine.as_deref() == Some("local") {
        return decision(false, "the caller pinned the child to this machine".into());
    }
    // These are read off words of the prompt, so an explicit "node" wins over
    // them, except over `gh`, which fails on a node whoever asked for it.
    let asked_node = request.machine.as_deref() == Some("node");
    if let Some(resource) = request.mac_only_resource.as_deref().filter(|r| !r.is_empty() && (!asked_node || *r == "gh")) {
        let word = request.mac_only_word.as_deref().filter(|w| !w.is_empty()).map(|w| format!(" (the prompt says \"{w}\")")).unwrap_or_default();
        return decision(false, format!("needs {}, the same reason a card's stayLocal keeps it here{word}", resource_label(resource)));
    }
    if request.machine.as_deref() != Some("node") {
        if let Some(place) = request.local_place.as_deref().filter(|p| !p.is_empty()) {
            return decision(false, format!("{place}: a node does not have it"));
        }
    }
    if !request.is_git_repo {
        return decision(false, "cwd is not a git repository: a node has nothing to clone or push".into());
    }
    decision(true, "cwd is a git repository (GitHub origin or local-only): a node can clone and push to it".into())
}

/// What only this machine can hand the child, read off words of the prompt and
/// profile: `(resource, word)`. `stay_local` is the rule of a card's pin.
/// `gh` comes first: an explicit "node" does not lift it, so another word of the
/// prompt must not hide it. On a full machine the browser words are read more
/// closely ([`read_browser_words`]): forbidden and headless ones do not hold.
pub fn mac_only_match_of(prompt: &str, agent_type: Option<&str>, mac_full: bool, stay_local: impl FnOnce(&str) -> Option<String>) -> Option<(&'static str, String)> {
    static RULES: LazyLock<[(&str, Regex); 4]> = LazyLock::new(|| {
        let rule = |pattern: &str| Regex::new(&format!("(?i-u){pattern}")).expect("static pattern");
        [
            ("gh", rule(r"\bgh(?u:\s)+(pr|issue|run|api|release|repo|auth|workflow|check)\b|\bgithub cli\b")),
            ("browser", rule(BROWSER_WORK)),
            ("jarvis", rule(r"\bjarvis\b|\bimessage\b|\bwhatsapp\b|\bgmail\b|\bcalendar\b")),
            ("session", rule(r"\bsession_(list|read|send)\b|\btopics-term\b|\btmux\b")),
        ]
    });
    let text = format!("{prompt}\n{}", agent_type.unwrap_or_default());
    let named = RULES.iter().find_map(|(resource, rule)| {
        let word = if mac_full && *resource == "browser" { read_browser_words(&text).holds } else { rule.find(&text).map(|m| m.as_str().to_string()) };
        Some((*resource, word?))
    });
    named.or_else(|| Some(("macos", stay_local(&text)?)))
}

fn is_inside(child: &str, root: &str) -> bool {
    let root = root.trim_end_matches('/');
    !root.is_empty() && (child == root || child.strip_prefix(root).is_some_and(|rest| rest.starts_with('/')))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalPlaceInput {
    pub cwd: String,
    pub prompt: String,
    pub own_checkout: String,
    pub data_dirs: Vec<String>,
    pub scratch_dirs: Vec<String>,
}

/// What ties a spawn to this machine without anyone saying so.
pub fn local_place_of(input: &LocalPlaceInput) -> Option<&'static str> {
    static LOOPBACK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?-u:\b)127\.0\.0\.1(?-u:\b)|(?-u:\b)localhost(?-u:\b)|\[::1\]").expect("static pattern")
    });
    if is_inside(&input.cwd, &input.own_checkout) {
        return Some("cwd is this server's own checkout");
    }
    if input.data_dirs.iter().any(|d| is_inside(&input.cwd, d)) {
        return Some("cwd is inside this machine's data folder");
    }
    if input.scratch_dirs.iter().any(|d| is_inside(&input.cwd, d)) {
        return Some("cwd is a scratch folder of this machine");
    }
    LOOPBACK.is_match(&input.prompt).then_some("the prompt names 127.0.0.1, a service of this machine")
}

/// The mandate as it is SENT to a node: the parent's own checkout written as relative
/// paths, since an absolute path of this machine would not exist there. Never what decides
/// whether the child may leave: a file left out of git is not in the node's copy.
pub fn relative_to_checkout(prompt: &str, cwd: &str, home: &str) -> String {
    let root = cwd.trim_end_matches('/');
    if root.is_empty() {
        return prompt.to_string();
    }
    let mut forms = vec![root.to_string()];
    if let Some(rest) = Some(root).filter(|_| !home.is_empty()).and_then(|r| r.strip_prefix(home)).filter(|r| r.starts_with('/')) {
        forms.push(format!("~{rest}"));
    }
    let ends_word = |next: Option<char>| next.is_none_or(|c| !(c.is_ascii_alphanumeric() || "_.-".contains(c)));
    let mut out = prompt.to_string();
    for form in &forms {
        let mut said = String::new();
        let mut rest = out.as_str();
        while let Some(at) = rest.find(form.as_str()) {
            said.push_str(&rest[..at]);
            let after = &rest[at + form.len()..];
            let inside = after.strip_prefix('/').filter(|tail| tail.chars().next().is_some_and(|c| !c.is_whitespace() && !"`'\")".contains(c)));
            match inside {
                // A path inside the checkout: relative.
                Some(tail) => rest = tail,
                // The checkout itself.
                None => {
                    let tail = after.strip_prefix('/').unwrap_or(after);
                    if ends_word(tail.chars().next()) {
                        said.push('.');
                        rest = tail;
                    } else {
                        said.push_str(form);
                        rest = after;
                    }
                }
            }
        }
        said.push_str(rest);
        out = said;
    }
    out
}

/// One place a mandate cites a path of the parent's checkout: as written, and what it may
/// name relative to the checkout ("" = the checkout itself), with and without what trails it.
#[derive(Debug, PartialEq)]
pub struct Mention {
    pub written: String,
    pub candidates: Vec<String>,
}

/// The absolute form and, under the home folder, `~`, `$HOME` and `${HOME}`.
fn checkout_forms(cwd: &str, home: &str) -> Vec<String> {
    let root = cwd.trim_end_matches('/');
    if root.is_empty() {
        return Vec::new();
    }
    let mut forms = vec![root.to_string()];
    if let Some(tail) = Some(root).filter(|_| !home.is_empty()).and_then(|r| r.strip_prefix(home)).filter(|r| r.starts_with('/')) {
        forms.extend(["~", "$HOME", "${HOME}"].map(|h| format!("{h}{tail}")));
    }
    forms
}

/// `checkoutMentions`.
pub fn checkout_mentions(prompt: &str, cwd: &str, home: &str) -> Vec<Mention> {
    static TRAILER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:(?-u::\d+)|#L(?-u:\d)+(?:-L?(?-u:\d)+)?|[.,;:!?)\]}*])+$").expect("static pattern"));
    let forms = checkout_forms(cwd, home);
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut out = Vec::new();
    let mut from = 0;
    while from < prompt.len() {
        // The leftmost form; at the same place, the first one listed.
        let Some((at, form)) = forms.iter().filter_map(|f| prompt[from..].find(f.as_str()).map(|at| (from + at, f))).min_by_key(|(at, _)| *at) else { break };
        let before = prompt[..at].chars().next_back();
        let mut after = prompt[at + form.len()..].chars();
        let next = after.next();
        // Not the tail of a longer path, and not `<cwd>-old` nor `<cwd>.bak`.
        let tail_of_path = before.is_some_and(|c| word(c) || ".~}/-".contains(c));
        let longer_name = next.is_some_and(|c| word(c) || c == '-' || (c == '.' && after.next().is_some_and(|d| word(d) || d == '-')));
        if tail_of_path || longer_name {
            from = at + prompt[at..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        let mut end = at + form.len();
        if next == Some('/') {
            let stop = |c: char| c.is_whitespace() || "`'\"<>|".contains(c);
            end += prompt[end..].find(stop).unwrap_or(prompt.len() - end);
        }
        let written = &prompt[at..end];
        let tail = prompt[at + form.len()..end].get(1..).unwrap_or_default().to_string();
        let bare = TRAILER.replace(&tail, "").into_owned();
        let mut candidates = vec![tail];
        if candidates[0] != bare {
            candidates.push(bare);
        }
        out.push(Mention { written: TRAILER.replace(written, "").into_owned(), candidates });
        from = end;
    }
    out
}

/// `git -C <cwd> <args>`: the exit code and stdout.
pub type CheckoutGit<'a> = &'a dyn Fn(&str, &[&str]) -> (i32, String);

/// `posix.normalize` of a path relative to the checkout.
fn normal(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() { ".".into() } else { parts.join("/") }
}

fn in_node_copy(git: CheckoutGit, cwd: &str, rel: &str, isolated_base: Option<&str>) -> bool {
    let tree = isolated_base.map_or_else(|| "HEAD".to_string(), |b| format!("refs/remotes/origin/{b}"));
    let (code, listed) = git(cwd, &["--literal-pathspecs", "ls-tree", &tree, "--", rel]);
    let committed = code == 0 && !listed.trim().is_empty();
    if isolated_base.is_some() || committed {
        return committed;
    }
    // Not committed yet: the snapshot takes it unless git ignores it. A nested repo lists
    // as its folder, never as the file inside it, which the snapshot does not carry.
    let (code, listed) = git(cwd, &["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", rel]);
    let inside = format!("{rel}/");
    if code != 0 || !listed.split('\0').any(|f| f == rel || f.starts_with(&inside)) {
        return false;
    }
    // A force-added ignored file is in the parent's index but not in the snapshot's.
    git(cwd, &["check-ignore", "--no-index", "-q", "--", rel]).0 == 1
}

fn carried(git: CheckoutGit, cwd: &str, path: &str, isolated_base: Option<&str>) -> bool {
    let rel = normal(path);
    if rel == "." {
        return true;
    }
    if rel == ".." || rel.starts_with("../") || rel.split('/').any(|p| p == ".git") {
        return false;
    }
    if isolated_base.is_some() {
        return in_node_copy(git, cwd, &rel, isolated_base);
    }
    // A link is only as good as what it points at.
    let (Ok(root), Ok(real)) = (std::fs::canonicalize(cwd), std::fs::canonicalize(std::path::Path::new(cwd).join(&rel))) else { return false };
    let Ok(target) = real.strip_prefix(&root) else { return false };
    let target = target.to_string_lossy().replace('\\', "/");
    in_node_copy(git, cwd, &rel, None) && (target == rel || target.is_empty() || in_node_copy(git, cwd, &target, None))
}

/// The first path of the checkout the mandate cites that the node's copy would not have
/// (`uncarriedMention`): a gitignored file, one outside git, one not on origin's branch.
pub fn uncarried_mention(git: CheckoutGit, prompt: &str, cwd: &str, home: &str, isolated_base: Option<&str>) -> Option<String> {
    let mentions = checkout_mentions(prompt, cwd, home);
    let first = mentions.first()?;
    // The node's checkout is the repo's root: from a subfolder a relative path would point elsewhere.
    let (code, prefix) = git(cwd, &["rev-parse", "--show-prefix"]);
    if code != 0 || !prefix.trim().is_empty() {
        return Some(first.written.clone());
    }
    mentions.into_iter().find(|m| !m.candidates.iter().any(|path| carried(git, cwd, path, isolated_base))).map(|m| m.written)
}

/// The port or the folder of this machine a mandate names, when only the MANDATE is asked:
/// the case of a child this machine cannot start now (SUBAGENT-42), where its working
/// directory no longer matters because the node gets a copy of it. Apps of this machine
/// are [`mac_only_match_of`]'s question.
pub fn mandate_tie_of(mandate: &str, own_dirs: &[String]) -> Option<String> {
    static TIES: LazyLock<[(Regex, &str); 3]> = LazyLock::new(|| {
        let tie = |pattern: &str, why| (Regex::new(pattern).expect("static pattern"), why);
        [
            tie(r"(?i)(?-u:\b)127\.0\.0\.1(?-u:\b)|(?-u:\b)localhost(?-u:\b)|\[::1\]", "the prompt names 127.0.0.1, a service of this machine"),
            tie(r"(?i)(?-u:\b)(?:port|porta)\s+\d{2,5}(?-u:\b)|(?:^|[\s(`'\x22]):\d{4,5}(?-u:\b)", "the prompt names a port of this machine"),
            tie(r"\$(?:HOME|\{HOME\})/|(?:^|[^\w.\-])(?:/Volumes|(?:/private)?/var/folders)/", "the prompt names a folder of this machine"),
        ]
    });
    if let Some((_, why)) = TIES.iter().find(|(rule, _)| rule.is_match(mandate)) {
        return Some(why.to_string());
    }
    own_dirs.iter().map(|d| d.trim_end_matches('/')).filter(|d| !d.is_empty()).find_map(|root| {
        let named = Regex::new(&format!(r"(?:^|[^\w.\-]){}(?:$|[^\w.\-])", regex::escape(root))).ok()?;
        named.is_match(mandate).then(|| format!("the prompt names {root}, a folder of this machine"))
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildNodeCandidate {
    pub machine_id: String,
    pub name: String,
    pub online: bool,
    pub slots: i64,
    pub load: i64,
}

/// The first online node with a free seat; `None` means this machine.
pub fn pick_node_for_child(nodes: &[ChildNodeCandidate]) -> Option<&ChildNodeCandidate> {
    nodes.iter().find(|n| n.online && n.load < n.slots)
}

/// Starts the child's run on the node picked. `Err` is a failure of the call,
/// `Ok(Err(..))` a node with no address or token.
pub fn start_remote_child_run(node: &ChildNodeCandidate, body: &Value, client: &dyn NodeClientPort) -> Result<Result<String, &'static str>, String> {
    let base_url = client.base_url_of(&node.machine_id).filter(|u| !u.is_empty());
    let token = client.token_of(&node.machine_id).filter(|t| !t.is_empty());
    let (Some(base_url), Some(token)) = (base_url, token) else { return Ok(Err("node address or token unavailable")) };
    Ok(Ok(client.create_run(&base_url, &token, body)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_names_what_it_needs_of_this_machine() {
        let of = |prompt: &str| mac_only_match_of(prompt, None, false, |text| text.contains("~/").then(|| "~/".to_string()));
        let resource = |prompt: &str| of(prompt).map(|m| m.0);
        assert_eq!(of("open the page in the Browser"), Some(("browser", "Browser".into())));
        assert_eq!(resource("read tmux"), Some("session"));
        assert_eq!(resource("document ~/.claude"), Some("macos"));
        assert_eq!(resource("refactor a.txt"), None);
        // `gh` is found before the word that would hide it; a bare CI or PR is not it.
        assert_eq!(of("tell me on WhatsApp what `gh pr checks` says"), Some(("gh", "gh pr".into())));
        assert_eq!(resource("review the PR and its CI"), None);
        // A full machine reads the browser words closely, and only those.
        let full = |prompt: &str| mac_only_match_of(prompt, None, true, |_| None).map(|m| m.0);
        assert_eq!((resource("never open the browser"), full("never open the browser")), (Some("browser"), None));
        assert_eq!((full("look at the browser pane"), full("read tmux, no browser")), (Some("browser"), Some("session")));
        assert_eq!(mac_only_match_of("go", Some("jarvis"), false, |_| None).map(|m| m.0), Some("jarvis"));
    }

    #[test]
    fn only_what_the_mandate_names_of_this_machine_keeps_a_blocked_child_here() {
        let own = vec!["/Users/a/.topics".to_string(), "/tmp".into(), "/Users/a".into()];
        for named in ["curl 127.0.0.1", "the server on port 3333", "open :13333 now", "read $HOME/x", "cp /Volumes/disk/y", "see /tmp/out", "read /Users/a/.topics/topics.db"] {
            assert!(mandate_tie_of(named, &own).is_some(), "{named}");
        }
        for free in ["refactor src/a.ts", "version 1:2", "the /tmpl folder"] {
            assert_eq!(mandate_tie_of(free, &own), None, "{free}");
        }
        let sent = relative_to_checkout("read /home/u/p/src/a.ts and ~/p/b, list /home/u/p/ then `/home/u/p`, not /home/u/pz", "/home/u/p", "/home/u");
        assert_eq!(sent, "read src/a.ts and b, list . then `.`, not /home/u/pz");
    }

    #[test]
    fn an_explicit_node_wins_over_a_word_of_the_prompt_but_not_over_gh() {
        let request = |resource: &str, machine: Option<&str>| RemoteSpawnRequest {
            is_git_repo: true,
            mac_only_resource: Some(resource.into()),
            mac_only_word: Some("WhatsApp".into()),
            machine: machine.map(str::to_string),
            ..Default::default()
        };
        assert!(decide_remote_spawn(&request("jarvis", Some("node"))).remote);
        assert!(!decide_remote_spawn(&request("gh", Some("node"))).remote);
        let kept = decide_remote_spawn(&request("jarvis", None));
        assert!(!kept.remote && kept.reason.ends_with("keeps it here (the prompt says \"WhatsApp\")"), "{}", kept.reason);
    }

    #[test]
    fn a_file_the_node_copy_would_not_have_keeps_the_child_here() {
        let dir = std::env::temp_dir().join(format!("topics-carried-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let git = |at: &str, args: &[&str]| {
            let out = std::process::Command::new("git").arg("-C").arg(at).args(["-c", "user.email=a@b", "-c", "user.name=a"]).args(args).output().unwrap();
            (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned())
        };
        for (name, text) in [(".gitignore", "secret.env\n"), ("kept.rs", "x"), ("secret.env", "y"), ("sub/a.txt", "z")] {
            std::fs::write(dir.join(name), text).unwrap();
        }
        git(&cwd, &["init", "-q"]);
        git(&cwd, &["add", "kept.rs", ".gitignore"]);
        git(&cwd, &["commit", "-qm", "one"]);
        let ask = |prompt: String| uncarried_mention(&git, &prompt, &cwd, "", None);
        assert_eq!(ask(format!("read {cwd}/kept.rs:12, then {cwd}/sub/a.txt.")), None);
        assert_eq!(ask(format!("work in {cwd}. Then stop")), None);
        assert_eq!(ask(format!("read `{cwd}/secret.env`")), Some(format!("{cwd}/secret.env")));
        assert_eq!(ask(format!("read {cwd}/missing.rs")), Some(format!("{cwd}/missing.rs")));
        assert_eq!(ask(format!("look at {cwd}-old/secret.env and /backup{cwd}/secret.env")), None);
        let sub = format!("{cwd}/sub");
        assert_eq!(uncarried_mention(&git, &format!("read {sub}/a.txt"), &sub, "", None), Some(format!("{sub}/a.txt")));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
