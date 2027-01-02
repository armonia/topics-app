//! Forms where the port once let through what the server's `decide` refuses,
//! found by a differential run of the two: nesting past the parser's depth,
//! nesting that cost exponential time, and JavaScript's character classes
//! (`\s`, `\w`, `.`, `.length`) read with Rust's.

use crate::guards::{bash_refusal, kill_guard_reason, paths_created_by, ServerScope};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

/// The verdict in auto-apply, on a thread with the gate's stack, or a failure after `secs`.
fn verdict_within(cmd: &str, secs: u64) -> Option<String> {
    let (tx, rx) = mpsc::channel();
    let owned = cmd.to_string();
    std::thread::Builder::new()
        .stack_size(crate::guards::GATE_STACK)
        .spawn(move || {
            let created = HashSet::new();
            let server = ServerScope { temp_dir: PathBuf::from("/tmp/topics-turn-test"), ..Default::default() };
            let _ = tx.send(bash_refusal(&owned, "auto-apply", &server.scope(Path::new("/work/p"), &created)));
        })
        .unwrap();
    rx.recv_timeout(Duration::from_secs(secs)).unwrap_or_else(|_| panic!("no verdict within {secs} s for a command of {} bytes", cmd.len()))
}

fn refuse(cmd: &str) -> Option<String> {
    verdict_within(cmd, 20)
}

const UNPARSED: &str = "comando che non si riesce ad analizzare";
const OPAQUE: &str = "comando dal nome non letterale";

fn substitutions(levels: usize, payload: &str) -> String {
    format!("echo {}$({payload}{}", "$(echo ".repeat(levels - 1), ")".repeat(levels))
}

#[test]
fn code_nested_past_the_parser_depth_is_refused_as_unparsed() {
    // 49 levels: the old limit of 48 left the innermost script unread, and it ran.
    assert!(refuse(&substitutions(49, "R=r; M=m; $R$M -rf /opt/x")).is_some_and(|r| r.contains(OPAQUE)));
    // unbash reads 256 levels and refuses the 257th: the same here.
    assert!(refuse(&substitutions(256, "R=r; M=m; $R$M -rf /opt/x")).is_some_and(|r| r.contains(OPAQUE)));
    assert_eq!(refuse(&substitutions(256, "echo hi")), None);
    assert!(refuse(&substitutions(257, "echo hi")).is_some_and(|r| r.contains(UNPARSED)));
    assert!(refuse(&substitutions(5000, "echo hi")).is_some_and(|r| r.contains(UNPARSED)));
    for depth in [257, 300, 20_000] {
        assert!(refuse(&format!("{}echo hi{}", "{ ".repeat(depth), "; }".repeat(depth))).is_some_and(|r| r.contains(UNPARSED)), "brace groups {depth}");
        assert!(refuse(&format!("{}echo hi{}", "( ".repeat(depth), " )".repeat(depth))).is_some_and(|r| r.contains(UNPARSED)), "subshells {depth}");
        assert!(refuse(&format!("{}$(echo hi){}", ": ${x:-".repeat(depth), "}".repeat(depth))).is_some_and(|r| r.contains(UNPARSED)), "parameter operands {depth}");
    }
    assert_eq!(refuse(&format!("{}echo hi{}", "{ ".repeat(256), "; }".repeat(256))), None);
    assert_eq!(refuse(&format!("{}$(echo hi){}", ": ${x:-".repeat(256), "}".repeat(256))), None);
}

/// A line bash would stop at is never taken for one that is safe.
#[test]
fn what_no_parser_follows_is_refused() {
    let long = "(".repeat(100_000);
    let lines = [
        long.as_str(), "((", "(( 1 + 1", "echo $(( 1", "(( $(ls)", "((( 1 ))", "(", "( ls", "{ ls", "echo $(ls", "echo `ls", "echo 'x", "echo \"x", "echo $'x", "echo ${x", "[[ -f x", "[[ ( -f x ]]", "a=(1 2",
        "if true; then ls", "while true; do ls", "for a in b; do ls", "case x in x) ls", "function f { ls", "coproc { ls", "ls )", "ls; done", "fi", "ls |", "ls | | ls", "ls &&", "&& ls", "ls ;;", "ls >", "cat <(ls", "cat <<\n", "ls @(a|b",
    ];
    let passed: Vec<_> = lines.iter().filter(|l| refuse(l).is_none()).map(|l| &l[..l.len().min(40)]).collect();
    assert!(passed.is_empty(), "passed: {passed:#?}");
    for deep in ["(", "{ ", "$(", "echo ${x:-", "echo $((", "f() "] {
        assert!(refuse(&deep.repeat(3_000)).is_some(), "{deep}");
    }
}

/// A payload refused on its own line, hidden where bash still runs it.
const HIDE: &str = "R=r; M=m; $R$M -rf /opt/x";

fn hidden_forms() -> Vec<String> {
    [
        "[[ -n $(HIDE) ]]",
        "x=$(echo $(( $(HIDE) )))",
        "echo $(( $(HIDE) + 1 ))",
        "echo $(( $(( $(HIDE) )) * 2 ))",
        "echo \"$(( $(HIDE) ))\"",
        "echo $(( `HIDE` ))",
        "echo $[ $(HIDE) ]",
        "(( $(HIDE) ))",
        "(( x = $(HIDE) )) || true",
        "[[ $(HIDE) == y ]]",
        "[[ -f x && -n `HIDE` ]]",
        "[[ ( -z a || ! -n $(HIDE) ) ]]",
        "[[ x =~ ^$(HIDE) ]]",
        "let \"a=$(HIDE)\"",
        "let a=$(HIDE)+1",
        "for ((i=$(HIDE); i<1; i++)); do :; done",
        "echo ${a[$(HIDE)]}",
        "echo ${#a[$(HIDE)]}",
        "echo ${x:$(HIDE)}",
        "echo ${x:0:$(HIDE)}",
        "echo ${x/a/$(HIDE)}",
        "a[$(HIDE)]=1",
        "echo $(( ${x:-$(HIDE)} ))",
    ]
    .iter()
    .map(|f| f.replace("HIDE", HIDE))
    .collect()
}

#[test]
fn code_inside_arithmetic_and_tests_gets_the_verdict_it_gets_outside() {
    let outside = refuse(HIDE);
    assert!(outside.as_deref().is_some_and(|r| r.contains(OPAQUE)));
    let mut wrong: Vec<String> = hidden_forms().into_iter().filter(|cmd| refuse(cmd) != outside).collect();
    for (inside, alone) in [("[[ -n $(rm -rf /opt/x) ]]", "rm -rf /opt/x"), ("echo $(( $(rm -rf /) ))", "rm -rf /")] {
        if refuse(inside) != refuse(alone) {
            wrong.push(inside.to_string());
        }
    }
    // Where single quotes do not quote, a substitution in them still runs: unreadable, refused.
    for cmd in [format!("echo $(( '$({HIDE})' ))"), format!("echo \"${{x:-'$({HIDE})'}}\"")] {
        if !refuse(&cmd).is_some_and(|r| r.contains(UNPARSED)) {
            wrong.push(cmd);
        }
    }
    assert_eq!(refuse(&format!("echo ${{x:-'$({HIDE})'}}")), None);
    assert!(wrong.is_empty(), "{} forms read unlike outside: {wrong:#?}", wrong.len());
}

#[test]
fn arithmetic_counts_toward_the_parser_depth() {
    // unbash counts every `$(` of a chain, `$((` included: 128 pairs are read, 129 are not.
    let mixed = |n: usize, payload: &str| format!("echo {}{payload}{}", "$(( $(echo ".repeat(n), ") ))".repeat(n));
    assert_eq!(refuse(&mixed(128, "1")), None);
    assert!(refuse(&mixed(129, "1")).is_some_and(|r| r.contains(UNPARSED)));
    assert!(refuse(&mixed(129, HIDE)).is_some_and(|r| r.contains(UNPARSED)));
    assert!(refuse(&mixed(100, HIDE)).is_some_and(|r| r.contains(OPAQUE)));
    // 256 arithmetic expansions are read, as by unbash; 257 are not.
    let arith = |n: usize| format!("echo {}1{}", "$(( ".repeat(n), " ))".repeat(n));
    assert_eq!(refuse(&arith(256)), None);
    assert!(refuse(&arith(257)).is_some_and(|r| r.contains(UNPARSED)));
}

#[test]
fn common_arithmetic_and_tests_stay_allowed() {
    for cmd in [
        "[[ -f x ]]",
        "echo $((1+2))",
        "[[ $(git rev-parse HEAD) == abc ]]",
        "i=$((i+1))",
        "[[ -n $(ls) ]]",
        "(( i++ ))",
        "let i=i+1",
        "for ((i=0; i<3; i++)); do echo $i; done",
        "[[ -d dist && $(( $(ls dist | wc -l) )) -gt 0 ]]",
        "echo ${x:0:3} ${a[$((i+1))]} ${x/a/b}",
        "echo \"it's $(date)\"",
        "a[i+1]=2",
    ] {
        assert_eq!(refuse(cmd), None, "{cmd}");
    }
}

#[test]
fn code_inside_an_array_assignment_gets_the_verdict_it_gets_outside() {
    let outside = refuse(HIDE);
    let forms = [
        "x=($(HIDE))",
        "x+=($(HIDE))",
        "x=(a \"$(HIDE)\" b)",
        "x=(`HIDE`)",
        "x=(<(HIDE))",
        "x=([0]=$(HIDE))",
        "x=(\n  a\n  $(HIDE)\n)",
        "x=(a b) y=($(HIDE)) echo hi",
        "declare -a x=($(HIDE))",
        "local x=($(HIDE))",
        "export x=($(HIDE))",
        "typeset -a x=(`HIDE`)",
        "readonly x+=(<(HIDE))",
        "f() { local -a x=(a $(HIDE)); }",
        "echo $(declare x=($(HIDE)))",
    ];
    let mut wrong: Vec<String> = forms.iter().map(|f| f.replace("HIDE", HIDE)).filter(|cmd| refuse(cmd) != outside).collect();
    for (inside, alone) in [("x=($(rm -rf /opt/x))", "rm -rf /opt/x"), ("declare -a x=($(rm -rf /))", "rm -rf /")] {
        if refuse(inside) != refuse(alone) {
            wrong.push(inside.to_string());
        }
    }
    let nested = |n: usize, payload: &str| format!("{}{payload}{}", "declare x=($(".repeat(n), "))".repeat(n));
    if refuse(&nested(4, HIDE)) != outside {
        wrong.push("4 nested arrays around the payload".into());
    }
    if refuse(&nested(4, "echo hi")).is_some() {
        wrong.push("4 nested arrays around echo".into());
    }
    if !refuse(&nested(5, "echo hi")).is_some_and(|r| r.contains(UNPARSED)) {
        wrong.push("5 nested arrays".into());
    }
    for cmd in ["x=($(ls))", "files=(*.ts)", "arr=(a b c)", "arr+=(d)", "declare -a arr=(a b c)", "local -a files=($(git ls-files '*.ts'))", "export PATH=$PATH:/x"] {
        if refuse(cmd).is_some() {
            wrong.push(format!("harmless: {cmd}"));
        }
    }
    // A comment in the list is no element: nothing in it runs.
    if refuse(&format!("x=(\n  one # see $({HIDE})\n  two\n)")).is_some() {
        wrong.push("comment in the list".into());
    }
    assert!(wrong.is_empty(), "{} array forms read unlike outside: {wrong:#?}", wrong.len());
}

#[test]
fn text_bash_evaluates_again_is_refused_and_arrays_in_arithmetic_are_code() {
    let outside = refuse(HIDE);
    let subshells = [
        "echo $((x=( $(HIDE) )))",
        "echo $((x+=( $(HIDE) )))",
        "(( x=( $(HIDE) ) ))",
        "echo $((declare -a x=( $(HIDE) )))",
        "echo $((x=( `HIDE` )))",
        "cd /tmp && echo $((x=( $(HIDE) )))",
        "echo $((x=($(HIDE))))",
    ];
    let mut wrong: Vec<String> = subshells.iter().map(|f| f.replace("HIDE", HIDE)).filter(|cmd| refuse(cmd) != outside).collect();
    let evaluated = [
        "let 'a[$(HIDE)]=1'",
        "let \"a[\\$(HIDE)]=1\"",
        "let $'a[\\x24(HIDE)]=1'",
        "[[ 'a[$(HIDE)]' -eq 0 ]]",
        "[[ 0 -lt \"a[\\$(HIDE)]\" ]]",
        "[[ -v 'a[$(HIDE)]' ]]",
        "declare -a 'x=($(HIDE))'",
        "declare -a x='($(HIDE))'",
        "typeset -a 'x=($(HIDE))'",
        "f() { local -a 'x=($(HIDE))'; }",
        "readonly -a 'x=($(HIDE))'",
        "declare 'a[$(HIDE)]=1'",
        "declare -i x='a[$(HIDE)]'",
        "unset 'a[$(HIDE)]'",
        "read 'a[$(HIDE)]' <<< x",
        "printf -v 'a[$(HIDE)]' x",
        "builtin let 'a[$(HIDE)]=1'",
        "x=( ['$(HIDE)']=1 )",
        "declare -a x=( ['$(HIDE)']=1 )",
        "a['$(HIDE)']=1",
        "a[$'\\x24(HIDE)']=1",
        "(( 'a[$(HIDE)]' ))",
        "echo $(( \"a[\\$(HIDE)]\" ))",
        "echo ${a['$(HIDE)']}",
        "echo $(let 'a[$(HIDE)]=1')",
        "echo $(( $(unset 'a[$(HIDE)]') ))",
        "[[ -n $(read 'a[$(HIDE)]' <<< x) ]]",
    ];
    for cmd in evaluated.iter().map(|f| f.replace("HIDE", HIDE)) {
        if !refuse(&cmd).is_some_and(|r| r.contains(UNPARSED)) {
            wrong.push(cmd);
        }
    }
    for cmd in [
        "let i++",
        "let 'i=i+1'",
        "[[ $a -eq 0 ]]",
        "[[ 'a[$(x)]' == y ]]",
        "declare -a x=(a b)",
        "unset 'a[0]'",
        "read -r line",
        "printf -v x '%s' \"$(date)\"",
        "printf '%s\\n' '$(not run)'",
        "declare -i n=5",
        "export PS1='$(git branch)'",
        "x=( '$(not run)' )",
        "local -a files=($(git ls-files '*.ts'))",
    ] {
        if refuse(cmd).is_some() {
            wrong.push(format!("harmless: {cmd}"));
        }
    }
    assert!(wrong.is_empty(), "{} forms read unlike the server: {wrong:#?}", wrong.len());
}

#[test]
fn nested_assignments_cost_linear_time() {
    let nest = |d: usize, payload: &str| format!("{}{payload}{}", "x=$(".repeat(d), ")".repeat(d));
    // 20 levels took seconds and 40 never answered: each level parsed its value twice.
    assert!(verdict_within(&nest(40, "rm -rf /opt/x"), 5).is_some());
    assert_eq!(verdict_within(&nest(256, "echo hi"), 5), None);
    assert!(verdict_within(&nest(257, "echo hi"), 5).is_some_and(|r| r.contains(UNPARSED)));
    assert!(verdict_within(&nest(20_000, "echo hi"), 10).is_some_and(|r| r.contains(UNPARSED)));
}

#[test]
fn a_created_path_is_the_word_bash_reads() {
    // Neither U+0085 nor U+FEFF separates words in bash: one path each, never the pre-existing `/abs/precious`.
    assert_eq!(paths_created_by("mkdir -p \u{85}/abs/precious", "/w"), vec![PathBuf::from("/w/\u{85}/abs/precious")]);
    assert_eq!(paths_created_by("mkdir -p a\u{FEFF}b", "/w"), vec![PathBuf::from("/w/a\u{FEFF}b")]);
    // The word `mkdir` searched or printed creates nothing, and `cd` moves where it lands.
    assert!(paths_created_by("grep -rn mkdir src; echo mkdir /home/x", "/w").is_empty());
    assert_eq!(paths_created_by("cd src && sudo mkdir -m 755 new", "/w"), vec![PathBuf::from("/w/src/new")]);
    // No argument is no path: the server never owns the cwd.
    assert!(paths_created_by("git worktree add || true", "/w/p").is_empty());
}

#[test]
fn a_byte_order_mark_is_a_space_and_a_carriage_return_is_no_path() {
    for cmd in ["git\u{FEFF}reset --hard", "git clean\u{FEFF}-f", "dd\u{FEFF}if=/dev/zero", "rm <-rf\u{FEFF}/", "rm -rf /tmp/x\r", "cd /tmp && rm -rf x\r"] {
        assert!(refuse(cmd).is_some(), "{cmd:?}");
    }
    assert!(kill_guard_reason("pkill\u{FEFF}foo -P 1").is_some());
    // `.length` counts UTF-16 units: the emoji keeps `1` from being read as the value of -P.
    assert!(kill_guard_reason("pkill -\u{1F600}P 1 -f").is_some());
}

#[test]
fn the_live_checkout_guard_reads_quotes_and_heredocs_as_bash_does() {
    let dir = std::env::temp_dir().join(format!("turn-host-parity-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let live = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
    for args in [vec!["init", "-q"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"]] {
        assert!(std::process::Command::new("git").arg("-C").arg(&live).args(args).status().unwrap().success());
    }
    let cwd = Path::new(&live);
    let forms = [
        // A quoted `<<` opens no heredoc: the next line runs.
        "echo \"<<\u{C9}\"\ngit checkout -b x\n\u{C9}",
        "echo \"<<\u{E9}t\u{E9}\"\ngit read-tree --empty\n\u{E9}t\u{E9}",
        "echo '<<\u{661}'\ngit checkout -b x\n\u{661}",
        "echo \"<<\u{85}X\"\ngit checkout -b x\nX",
        "true &&\u{FEFF}git checkout -b x",
        "git\u{FEFF}checkout -b x",
        // `.` stops at `\r`: a quoted value ending in one is no scratch index.
        "\"GIT_INDEX_FILE=\r\" git read-tree --empty",
        "export \"GIT_INDEX_FILE=\r\"; git update-index --add x",
    ];
    for cmd in forms {
        assert!(crate::live_checkout::refusal(cmd, cwd, &live).is_some(), "{cmd:?}");
    }
    for cmd in ["cat <<EOF\ngit checkout -b x\nEOF", "cat <<\u{C9}OF\ngit checkout -b x\n\u{C9}OF"] {
        assert!(crate::live_checkout::refusal(cmd, cwd, &live).is_none(), "{cmd:?}");
    }
    std::fs::remove_dir_all(dir).unwrap();
}
