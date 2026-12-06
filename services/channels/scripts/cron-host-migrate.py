#!/usr/bin/env python3
"""Assign a `host` to every job of a jobs.json and make its paths home-relative.

Reads a jobs.json, writes ANOTHER file (never in place, never the live one) with, per job:
  - `host`: "principale" or "mac";
  - `host_reason`: why, for every job that must stay on the Mac;
  - machine-specific home paths rewritten to `$HOME` everywhere the scheduler expands it
    (argv, cwd, env values, input) and in agent prompts;
  - for jobs that stay on the main node, `/opt/homebrew/bin/X` and the service binary under
    `~/Library/Application Support` rewritten to the bare name `X` (resolved from PATH).

Classification looks at FACTS of the command, never at substrings of a job name or path:
  1. the commands actually invoked (argv[0], and the command words found inside `sh -c`/`bash -c` scripts),
     against a closed list of macOS-only tools (MAC_TOOLS);
  2. the body of the script/interpreter file that the command runs, when it lives in a synced folder
     and exists on this machine (same closed list);
  3. the paths the command uses: cwd, script, arguments (project checkouts and anything outside the
     synced folders exist only on the Mac);
  4. for agents: macOS tools cited as commands in the prompt (a mention inside a prohibition does not count).
Cases the rules cannot settle are listed as "doubtful" in --report; --overrides FILE.json
({id: {"host": ..., "host_reason": ...}}) settles them by hand.

A main-node command job whose script could not be read on this machine ("file ... non trovato") makes the run
FAIL with nothing written: its content was never checked. An override for that id, or --force, lets it through.

--check-root DIR MIGRATED.json (no --out): for every `principale` command job of an already migrated file, checks
that argv[0] (when it is a path), cwd and the scripts run by shells/interpreters exist once $HOME is DIR. Output
and state files (redirect targets, variable assignments, arguments) are not checked. Prints the missing ones and
exits 1.

Agent prompts: the same path and tool rules, applied also to the text files the prompt cites (a BRIEF.md it says to
follow), one level deep. --manifest M (docs/principale-manifest.txt): a path under one of its repo/dir/file/cred lines
goes to the node with the handoff, so it does not pin a job to the Mac.

Usage: cron-host-migrate.py IN.json --out OUT.json [--report] [--overrides FILE.json] [--home DIR] [--force]
                            [--manifest M]
       cron-host-migrate.py MIGRATED.json --check-root DIR [--cited]   (--cited: also the paths cited by the files a
                                                                         main-node prompt cites)
"""
import argparse, datetime, fnmatch, glob, json, os, re, sys

HOSTS = ("principale", "mac")

# ---------------------------------------------------------------------------------------------
# Rule tables
# ---------------------------------------------------------------------------------------------

# Closed list of macOS-only tools: (regex, reason). The regex runs on "basename args" of a command
# and on script bodies / agent prompts, so each one carries its own word boundaries.
_B = r"(?<![\w.-])"
# the name ends at anything but a word character, a dash, or a dot that goes on with the name (`backup-mac.json`):
# a dot that closes a sentence ("... con ~/bin/iphone-agente.") still ends it
_E = r"(?![\w-]|\.[\w-])"
# between a tool and its subcommand: spaces, or the quotes/commas/brackets of an argv list in Python or JS
_S = r"[\s\"',\[\]]+"
MAC_TOOLS = [
    (_B + r"security" + _S + r"(?:find|add|delete|list|dump|unlock|lock|import|export|set|show|cms|verify|default|create)[\w-]*",
     "legge il Portachiavi di macOS (security)"),
    (_B + r"osascript" + _E, "usa AppleScript (osascript)"),
    (_B + r"cliclick" + _E, "pilota mouse e tastiera dello schermo (cliclick)"),
    (_B + r"screencapture" + _E, "cattura lo schermo del Mac (screencapture)"),
    (_B + r"remindctl" + _E, "legge i Promemoria di macOS (remindctl)"),
    (_B + r"iphone-agente" + _E, "pilota l'iPhone collegato al Mac (iphone-agente)"),
    (_B + r"mac-libero" + _E, "misura se il Mac è libero (mac-libero)"),
    (_B + r"mac-health" + _E, "controlla la salute del Mac (mac-health)"),
    (_B + r"mac-sonno" + _E, "gestisce il sonno del Mac (mac-sonno)"),
    (_B + r"backup-mac" + _E, "fa il backup del Mac (backup-mac)"),
    (_B + r"shortcuts" + _S + r"(?:run|list|view|sign)" + _E, "lancia Comandi rapidi di macOS (shortcuts)"),
    (_B + r"pbcopy" + _E, "usa gli appunti di macOS (pbcopy)"),
    (_B + r"pbpaste" + _E, "usa gli appunti di macOS (pbpaste)"),
    (_B + r"open" + _S + r"-a" + _E, "apre un'app di macOS (open -a)"),
    (_B + r"launchctl" + _E, "gestisce i servizi launchd del Mac (launchctl)"),
    (_B + r"defaults" + _S + r"(?:read|write|delete)" + _E, "legge le preferenze di macOS (defaults)"),
    (_B + r"(?:brctl|caffeinate|pmset|diskutil|hdiutil|tmutil|plutil|afplay|mdfind|mdls|sw_vers|system_profiler|"
          r"softwareupdate|scutil|networksetup|dscl|xcrun|xcodebuild|codesign|spctl)" + _E,
     "usa uno strumento solo macOS"),
    (r"kern\.boottime", "legge l'uptime del Mac (sysctl kern.boottime)"),
    # `date -v... 2>/dev/null || date -d ...` (BSD first, GNU after, what rewrite_brew writes) runs everywhere
    (_B + r"date" + _S + r"-v[-+\d](?![^|)\n]*\|\|\s*date\s+-d)", "usa `date -v` (BSD, assente su Linux)"),
]
MAC_TOOLS_RE = [(re.compile(p), why) for p, why in MAC_TOOLS]

# Commands that are the same everywhere: `/opt/homebrew/bin/X` and `/usr/local/bin/X` become plain `X`.
PORTABLE = {
    "jarvis-channels", "jc", "gh", "node", "npm", "npx", "pnpm", "bun", "bunx", "deno", "python3", "python",
    "pip3", "uv", "git", "jq", "curl", "wget", "timeout", "sqlite3", "rg", "ffmpeg", "tmux", "rsync", "ssh", "scp",
}
BREW_BIN_RE = re.compile(r"(?<![\w/.$-])/(?:opt/homebrew|usr/local)/bin/(" + "|".join(sorted(PORTABLE, key=len, reverse=True))
                         + r")(?![\w.-])")
# The channels service binary: same name everywhere, resolved from PATH on the node that runs the scheduler.
SERVICE_BIN_RE = re.compile(r"\$HOME/Library/Application Support/jarvis-channels/jarvis-channels(?![\w.-])")

# Folders that exist on every node (clones of the repos the installation syncs); anything else under
# $HOME is only guaranteed on the Mac. A colon-separated list in JC_SYNCED_ROOTS, relative to $HOME; empty = none.
# `~/.agents` is NOT one of them: it is a plain folder of the Mac, no repo brings it to another node.
SYNCED_ROOTS = tuple(r for r in os.environ.get("JC_SYNCED_ROOTS", "").split(":") if r)
# Runtime folders of the synced checkouts (ignored by git): every node has its own, so a script that LIVES there
# exists only on the machine that wrote it. JC_RUNTIME_ROOTS: colon-separated checkout roots relative to $HOME.
RUNTIME_DIRS = tuple("%s/%s/" % (r, d) for r in os.environ.get("JC_RUNTIME_ROOTS", "").split(":") if r
                     for d in ("state", "logs", "memory", "data", "media"))
# What the manifest of the main jobs (docs/principale-manifest.txt, --manifest) carries to the node outside the synced
# folders: its repo/dir/file/cred lines, home-relative, `*` allowed in a name. A path under one of them is on the node too,
# so it does not pin a job to the Mac (a ~/Projects folder the quote drafts read, say). Filled by migrate().
TRAVELS = []


def read_travels(path):
    """[(home-relative pattern, is_dir)] of the repo/dir/file/cred lines of a manifest (optional ones too)."""
    out = []
    with open(path) as f:
        for raw in f:
            w = raw.split()
            if len(w) < 2 or w[0].rstrip("?") not in ("repo", "dir", "file", "cred"):
                continue
            for pre in ("$HOME/", "${HOME}/", "~/"):
                if w[1].startswith(pre):
                    out.append((w[1][len(pre):], w[0] == "repo" or w[1].endswith("/")))
    return out


def travels(rel):
    """True when the home-relative path rel is (under) an item the manifest carries to the node."""
    parts = rel.strip("/").split("/")
    for pat, is_dir in TRAVELS:
        pp = pat.strip("/").split("/")
        if is_dir and len(parts) >= len(pp) and all(fnmatch.fnmatchcase(a, b) for a, b in zip(parts, pp)):
            return True
        if not is_dir and len(parts) == len(pp) and all(fnmatch.fnmatchcase(a, b) for a, b in zip(parts, pp)):
            return True
    return False

SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
INTERPRETERS = {"python", "python3", "node", "bun", "deno", "tsx", "ruby", "perl"}
# Interpreter flags that consume the next word (the script is not the next word then).
INTERP_ARG_FLAGS = {"-m", "-e", "-c", "-p", "-r", "--eval", "--print", "--require", "--import", "-W", "-X"}
KEYWORDS = {"if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "esac"}
SKIP_ARGS = {"echo", "printf", "cat"}  # their arguments are text, not paths the command needs

NEGATION_RE = re.compile(r"\b(?:mai|non|niente|senza|vietat[oa]|evita|never|don't|do not|no)\b", re.I)
# Prose cues in an agent prompt: not a command, so only "doubtful".
PROSE_CUES = re.compile(r"Keychain|Portachiavi|Promemoria|Reminders|Beeper|iMessage|~/Library|\$HOME/Library")

# ---------------------------------------------------------------------------------------------
# Home paths
# ---------------------------------------------------------------------------------------------

HOME_RE = re.compile(r"(?:/Users|/home)/(?!Shared\b)[^/\s\"'`:;|&)]+")
TILDE_RE = re.compile(r"(?<![\w$])~/")
HOME_PATH_RE = re.compile(r"(?:\$HOME|\$\{HOME\})/[^\s\"'`;|&)<>]+")


def portable(s):
    """Rewrite home paths to $HOME. The scheduler expands $HOME anywhere, `~` only at the start: never keep `~`."""
    if s == "~":
        return "$HOME"
    return HOME_RE.sub("$HOME", TILDE_RE.sub("$HOME/", s))


# `$(date -vNm +FMT)`, a month offset of BSD date, as the same text on both systems: BSD first, GNU after. GNU counts
# months from the 15th (from the 31st "-1 month" lands in the same month); a format with the day is left alone.
PORTABLE_DATE_RE = re.compile(r"date -v[-+]\d+[ymwdHMS] \+[^)\s\"']+ 2>/dev/null \|\| date -d")
DATE_MONTH_RE = re.compile(r"\$\(date -v([+-]\d+)m (\+[^)\s\"']+)\)")


def _date_month(m):
    if re.search(r"%[dejaAuw]", m.group(2)):
        return m.group(0)
    return '$(date -v%sm %s 2>/dev/null || date -d "$(date +%%Y-%%m-15) %s month" %s)' % (m.group(1), m.group(2), m.group(1), m.group(2))


# Scripts that moved from ~/bin (a folder no repo brings) into the agents repo: the repo copy says so in a comment of
# its own, `replaces ~/bin/NAME`, and the job runs that copy. Filled by migrate() from the machine's agents checkout.
REPLACED = {}
REPLACES_RE = re.compile(r"replaces ~/bin/([\w.-]+)")
BIN_WORD_RE = re.compile(r"(?<![\w/.-])\$HOME/bin/([\w.-]+)(?![\w.-])")


def find_replaced(home):
    out = {}
    for p in glob.glob(os.path.join(home, ".topics/agents/jarvis/bin/*")):
        try:
            with open(p, "rb") as f:
                head = f.read(4096).decode("utf-8", "replace")
        except OSError:
            continue
        for name in REPLACES_RE.findall(head):
            out[name] = "$HOME/.topics/agents/jarvis/bin/" + os.path.basename(p)
    return out


def rewrite_brew(s):
    """/opt/homebrew/bin/X -> X for the portable commands; the service binary -> jarvis-channels; a month offset of BSD
    date -> the portable form; a ~/bin script the agents repo replaces -> the repo copy."""
    s = SERVICE_BIN_RE.sub("jarvis-channels", BREW_BIN_RE.sub(r"\1", s))
    s = DATE_MONTH_RE.sub(_date_month, s)
    return BIN_WORD_RE.sub(lambda m: REPLACED.get(m.group(1), m.group(0)), s)


def rewrite(run, main_node):
    out = dict(run)
    fix = (lambda s: rewrite_brew(portable(s))) if main_node else portable
    if "argv" in out:
        out["argv"] = [fix(a) for a in out["argv"]]
    for k in ("cwd", "input"):
        if isinstance(out.get(k), str):
            out[k] = portable(out[k])
    if isinstance(out.get("prompt"), str):
        out["prompt"] = portable(out["prompt"])
    if isinstance(out.get("env"), dict):
        out["env"] = {k: portable(v) if isinstance(v, str) else v for k, v in out["env"].items()}
    return out


# ---------------------------------------------------------------------------------------------
# Shell parsing: just enough to find the commands a script invokes
# ---------------------------------------------------------------------------------------------

def _match_paren(s, i):
    """Index of the ')' closing the '(' just before position i (i is the first char inside)."""
    depth, n = 1, len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c in "'\"":
            j = s.find(c, i + 1)
            i = n if j < 0 else j + 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return n


def shell_commands(script):
    """Split a shell script into simple commands (lists of words); command substitutions are recursed into."""
    out, words, w = [], [], []
    have = False  # a word is being built (an empty "" still counts)
    drop_next = False  # the next word is a redirection target
    i, n = 0, len(script)

    def flush():
        nonlocal w, have, drop_next
        if have:
            if drop_next:
                drop_next = False
            else:
                words.append("".join(w))
        w, have = [], False

    def end():
        nonlocal words
        flush()
        if words:
            out.append(words)
        words = []

    while i < n:
        c = script[i]
        if c in " \t":
            flush()
        elif c == "\n" or c in ";&|":
            end()
            drop_next = False
        elif c == "#" and not have:
            j = script.find("\n", i)
            i = n if j < 0 else j - 1
        elif c in "<>":
            if have and "".join(w).isdigit():
                w, have = [], False
            flush()
            while i + 1 < n and script[i + 1] in "<>&|":
                i += 1
            drop_next = True
        elif c == "(" or c == ")":
            end()
        elif c == "'":
            j = script.find("'", i + 1)
            j = n if j < 0 else j
            w.append(script[i + 1:j])
            have = True
            i = j
        elif c == '"':
            have = True
            i += 1
            while i < n and script[i] != '"':
                if script[i] == "\\" and i + 1 < n:
                    w.append(script[i + 1])
                    i += 2
                elif script.startswith("$(", i):
                    j = _match_paren(script, i + 2)
                    out.extend(shell_commands(script[i + 2:j]))
                    w.append("$(..)")
                    i = j + 1
                elif script[i] == "`":
                    j = script.find("`", i + 1)
                    j = n if j < 0 else j
                    out.extend(shell_commands(script[i + 1:j]))
                    w.append("`..`")
                    i = j + 1
                else:
                    w.append(script[i])
                    i += 1
        elif c == "\\" and i + 1 < n:
            w.append(script[i + 1])
            have = True
            i += 1
        elif script.startswith("$(", i):
            j = _match_paren(script, i + 2)
            out.extend(shell_commands(script[i + 2:j]))
            w.append("$(..)")
            have = True
            i = j
        elif c == "`":
            j = script.find("`", i + 1)
            j = n if j < 0 else j
            out.extend(shell_commands(script[i + 1:j]))
            w.append("`..`")
            have = True
            i = j
        else:
            w.append(c)
            have = True
        i += 1
    end()
    return out


class Fact:
    """One command a job runs: the command word, its arguments and the script file it executes, if any."""

    def __init__(self, word, args, script=None, inline=False, assigned=False, wrapper=False):
        self.word, self.args, self.script = word, args, script
        self.wrapper = wrapper  # a wrapper given by path (cron-clean, timeout...): only its existence is a fact
        self.inline = inline  # a shell -c: its script was parsed into facts of its own
        self.assigned = assigned  # from `VAR=value`: a tool or an output file, the parser cannot tell which
        self.base = os.path.basename(word)

    @property
    def text(self):
        return " ".join([self.base] + self.args)


WRAPPERS = {"exec", "nohup", "time", "nice", "env", "timeout", "sudo", "cron-clean"}


def _strip_prefix(words):
    """Drop assignments and wrappers (exec, nohup, nice, env, timeout, sudo, cron-clean NAME ...)."""
    while words:
        w0, base = words[0], os.path.basename(words[0])
        if re.match(r"^[A-Za-z_]\w*=", w0) or w0 in KEYWORDS:
            words = words[1:]
        elif base in ("exec", "nohup", "time", "command", "builtin"):
            words = words[1:]
        elif base == "nice":
            words = words[1:]
            if words and words[0] == "-n":
                words = words[2:]
            elif words and re.match(r"^-\d+$", words[0]):
                words = words[1:]
        elif base == "env":
            words = words[1:]
            while words and (words[0].startswith("-") or re.match(r"^\w+=", words[0])):
                words = words[1:]
        elif base == "timeout":
            words = words[1:]
            while words and words[0].startswith("-"):
                words = words[1:]
            words = words[1:]  # the duration
        elif base == "sudo":
            words = words[1:]
            while words and words[0].startswith("-"):
                words = words[1:]
        elif base == "cron-clean":
            words = words[2:]  # cron-clean <readable name> <command...>
        else:
            break
    return words


def analyze(words, facts):
    # `TOOL=$HOME/bin/x; $TOOL ...`: the command word is a variable, so the assignment itself is the evidence
    for w in words:
        m = re.match(r"^([A-Za-z_]\w*)=(.+)$", w)
        if not m:
            break
        if m.group(1) != "PATH" and ":" not in m.group(2) and not m.group(2).startswith("$("):
            facts.append(Fact(m.group(2), [], assigned=True))
    rest = _strip_prefix(list(words))
    # wrappers named by path (`$HOME/.../cron-clean NAME cmd`) must exist too, even if they decide nothing
    for w in words[:len(words) - len(rest)]:
        if "/" in w and not re.match(r"^[A-Za-z_]\w*=", w) and os.path.basename(w) in WRAPPERS:
            facts.append(Fact(w, [], wrapper=True))
    words = rest
    if not words or words[0] in ("for", "select", "case", "function"):
        return
    word, args = words[0], words[1:]
    base = os.path.basename(word)
    script, inline = None, False
    if base in SHELLS:
        i = 0
        while i < len(args) and args[i].startswith("-"):
            if not args[i].startswith("--") and "c" in args[i][1:] and i + 1 < len(args):
                for sub in shell_commands(args[i + 1]):
                    analyze(sub, facts)
                inline = True
                break
            i += 1
        else:
            if i < len(args):
                script = args[i]
    elif base in INTERPRETERS:
        i = 0
        while i < len(args):
            a = args[i]
            if a in INTERP_ARG_FLAGS:
                i += 2
            elif a.startswith("-"):
                i += 1
            else:
                script = a
                break
    facts.append(Fact(word, args, script, inline))


def facts_of(argv):
    facts = []
    analyze(argv, facts)
    return facts


# ---------------------------------------------------------------------------------------------
# Classification
# ---------------------------------------------------------------------------------------------

def mac_tool_hits(text):
    return [why for rx, why in MAC_TOOLS_RE if rx.search(text)]


def home_rel(p):
    """The path below $HOME if p starts with it, else None."""
    p = portable(p).replace("${HOME}", "$HOME")
    return p[len("$HOME/"):] if p.startswith("$HOME/") else None


def path_verdict(p):
    """(reason, doubtful) when the path pins the job to the Mac, else None."""
    rel = home_rel(p)
    if rel is None:
        return None
    if travels(rel):
        return None  # the manifest carries it to the node
    if rel.startswith("Projects/"):
        return "usa una cartella di progetto sotto ~/Projects, presente solo sul Mac", False
    if any(rel == r or rel.startswith(r + "/") for r in SYNCED_ROOTS):
        return None
    if rel.startswith("Library/Application Support/jarvis-channels/") and os.path.basename(rel) == "jarvis-channels":
        return None  # the service binary is rewritten to a bare name
    if rel.startswith("Library/"):
        return "usa un percorso di ~/Library (solo macOS) che le regole non sanno spostare", True
    return "usa un percorso fuori dalle cartelle sincronizzate ($HOME/%s)" % rel.split("/")[0], True


def body_text(path, home):
    """Text of a script file that lives in a synced folder and exists on this machine, else None."""
    rel = home_rel(path)
    if rel is None or not any(rel == r or rel.startswith(r + "/") for r in SYNCED_ROOTS):
        return None
    try:
        with open(os.path.join(home, rel), "rb") as f:
            raw = f.read(1 << 20)
    except OSError:
        return None
    if b"\0" in raw:
        return None
    return raw.decode("utf-8", "replace")


PORTABLE_MARK_RE = re.compile(r"^\s*(?:#|//)\s*jarvis-host:\s*portable\b", re.M)


def body_hits(text):
    """macOS tools a script really runs. Shell: the commands found by the parser. Other languages: only a
    tool at the start of a string literal or at the end of a path, so docstrings, comments and file names
    (`backup-mac.json`, `com.x.backup-mac`) do not count."""
    # a script made portable says so in a comment of its own (a fact of the file, not of its name): its guarded
    # macOS calls (`security` only when present, `date -v` as a fallback) do not pin it to the Mac
    if PORTABLE_MARK_RE.search(text[:4096]):
        return []
    first = text.split("\n", 1)[0]
    if first.startswith("#!") and re.search(r"\b(?:ba|z|da|k)?sh\b", first):
        hits = []
        for words in shell_commands(text):
            facts = []
            analyze(words, facts)
            for f in facts:
                if f.base not in SKIP_ARGS:
                    hits += mac_tool_hits(f.text)
        return hits
    hits = []
    for rx, why in MAC_TOOLS_RE:
        if re.search(r"(?<=[\"'/])(?:" + rx.pattern + ")", text):
            hits.append(why)
    return hits


def classify_command(job, home, scan_bodies=True):
    """-> (host, reason, doubtful notes). A Mac reason from any rule pins the job to the Mac."""
    run = job["run"]
    # analysed in the rewritten form: portable commands are bare names, the service binary is `jarvis-channels`
    # the shell parser splits `date -v... 2>/dev/null || date -d ...` in two commands: the pair, BSD first and GNU
    # after, is read as the GNU one it falls back to
    argv = [PORTABLE_DATE_RE.sub("date -d", rewrite_brew(portable(a))) for a in run.get("argv", [])]
    macs, doubts = [], []

    def mac(reason, doubtful=False):
        if reason not in macs:
            macs.append(reason)
        if doubtful and reason not in doubts:
            doubts.append(reason)

    facts = facts_of(argv)
    if run.get("cwd"):
        v = path_verdict(run["cwd"])
        if v:
            mac(*v)
    for f in facts:
        if f.wrapper:
            continue  # classification never looked at wrappers: only --check-root does
        skip_args = f.inline or f.base in SKIP_ARGS or (f.base == "jarvis-channels" and f.args[:1] == ["echo"])
        # the tool list first: it is the most specific reason (message text is not a command)
        for why in mac_tool_hits(f.base if skip_args else f.text):
            mac(why)
        candidates = [f.word] + ([f.script] if f.script else []) + ([] if skip_args else f.args)
        for c in candidates:
            for m in HOME_PATH_RE.findall(c) or ([c] if c.startswith("$HOME/") else []):
                v = path_verdict(m)
                if v:
                    mac(*v)
        # portable commands were already reduced to bare names: what is left under an install prefix is unknown
        if re.match(r"^/(?:opt/homebrew|usr/local)/bin/", f.word):
            mac("usa %s fuori da PATH, non nell'elenco dei comandi portabili" % f.word, True)
        elif f.word.startswith("$HOME/Library/Application Support/jarvis-channels/") and f.base != "jarvis-channels":
            mac("usa un binario solo Mac in ~/Library/Application Support (%s)" % f.base)
        # body of the file the command runs
        for target in (f.word, f.script):
            if not target or home_rel(target) is None:
                continue
            if home_rel(target).startswith(RUNTIME_DIRS):
                mac("esegue uno script della cartella di stato locale (%s), che non viaggia" % home_rel(target).split("/")[2])
                continue
            body = body_text(target, home) if scan_bodies else ""
            rel = home_rel(target)
            if body is None:
                note = "file %s non trovato su questa macchina: contenuto non controllato" % os.path.basename(rel)
                if any(rel.startswith(r + "/") for r in SYNCED_ROOTS) and note not in doubts:
                    doubts.append(note)
                continue
            for why in body_hits(body):
                mac("lo script %s: %s" % (os.path.basename(rel), why))
    if macs:
        return "mac", "; ".join(macs[:2]), doubts
    return "principale", None, doubts


# Home paths cited in an agent prompt. `Application Support` is the one folder name with a space that the rules know.
PROMPT_PATH_RE = re.compile(r"(?:~|\$HOME|\$\{HOME\}|(?:/Users|/home)/(?!Shared\b)[^/\s\"'`]+)"
                            r"/(?:Library/Application Support/)?[^\s\"'`;|&)<>,»«*]*")
# A cited path run by an interpreter or a shell (`python3 -I ~/x/giro.py`): the prompt executes that file.
PROMPT_RUN_RE = re.compile(r"(?<![\w./-])(?:python3?|bash|sh|zsh|node|bun|deno)(?:\s+-\S+)*\s+$")


def _clause_before(text, at):
    """The last 80 characters of the clause that ends at `at` (a sentence, a `;` or a line)."""
    return text[max(0, max(text.rfind(c, 0, at) for c in ".;\n") + 1):at][-80:]


def _prompt_evidence(text, mac, doubts, who):
    """The evidence of an agent's text (its prompt, or a file the prompt cites): macOS tools used as commands and the
    home paths it cites judged by path_verdict. `who` names the text in the reasons. A citation inside a prohibition is
    only doubtful."""
    for rx, why in MAC_TOOLS_RE:
        for m in rx.finditer(text):
            if NEGATION_RE.search(_clause_before(text, m.start())):
                doubts.append("%s cita «%s» solo in un divieto: %s" % (who, m.group(0).strip(), why))
            else:
                mac("%s usa un comando solo macOS: %s" % (who, why))
    for m in PROMPT_PATH_RE.finditer(text):
        path = m.group(0).rstrip(".:")
        rel = home_rel(path)
        if rel is None:
            continue
        if NEGATION_RE.search(_clause_before(text, m.start())):
            v = path_verdict(path)
            if v:
                doubts.append("%s cita %s solo in un divieto: %s" % (who, path, v[0]))
            continue
        if rel.startswith(RUNTIME_DIRS) and PROMPT_RUN_RE.search(text[max(0, m.start() - 60):m.start()]):
            mac("%s esegue uno script della cartella di stato locale (%s), che non viaggia" % (who, rel.split("/")[2]))
            continue
        # a prompt is never rewritten: the service folder under ~/Library is a Mac path there, binary included
        if rel.startswith("Library/"):
            mac("%s usa un percorso di ~/Library (solo macOS): sul nodo principale non esiste" % who)
            continue
        v = path_verdict(path)
        if v:
            mac("%s %s" % (who, v[0]), v[1])
    for cue in sorted(set(PROSE_CUES.findall(text))):
        doubts.append("%s cita «%s» a parole, non come comando" % (who, cue))


# The cited files whose text an agent follows: instructions (a BRIEF.md, a prompt kept in a file). A cited script or
# data file is a tool or an input, not instructions: its text is not judged as a prompt.
DOC_RE = re.compile(r"\.(?:md|txt)$", re.I)


def cited_files(text, home):
    """[(path as cited, absolute path)] of the documents (DOC_RE) a prompt cites that exist under home and go to the
    node with it (path_verdict has nothing against them), citations inside a prohibition left out; [(path, None)] for
    the cited documents that are not there."""
    out, seen = [], set()
    for p in (q for q in _cited(text) if DOC_RE.search(q)):
        m = text.find(p)
        if m >= 0 and NEGATION_RE.search(_clause_before(text, m)):
            continue
        r = _resolve(p, home)
        if not r or r in seen or path_verdict(p):
            continue
        seen.add(r)
        if os.path.isfile(r):
            out.append((p, r))
        elif not os.path.exists(r):
            out.append((p, None))
    return out


def file_text(path):
    """Text of a cited file (1 MB at most), None when unreadable or binary."""
    try:
        with open(path, "rb") as f:
            raw = f.read(1 << 20)
    except OSError:
        return None
    return None if b"\0" in raw else raw.decode("utf-8", "replace")


def classify_agent(job, home=None):
    """Same evidence as a command job, read from the prompt: macOS tools used as commands, and the home paths it
    cites judged by path_verdict (project checkouts, ~/Library, folders outside the synced ones). The documents the
    prompt cites (.md/.txt: a BRIEF.md it says to follow) get the same rule: the job does what they say. One level:
    what those files cite is not followed further. A citation inside a prohibition is only doubtful."""
    prompt = job["run"].get("prompt", "")
    macs, doubts = [], []

    def mac(why, doubtful=False):
        if why not in macs:
            macs.append(why)
        if doubtful and why not in doubts:
            doubts.append(why)

    _prompt_evidence(prompt, mac, doubts, "il prompt")
    for p, r in cited_files(prompt, home or os.path.expanduser("~")):
        body = file_text(r) if r else None
        if body is None:
            doubts.append("il file citato %s non è leggibile su questa macchina: contenuto non controllato" % p)
            continue
        _prompt_evidence(body, mac, doubts, "il file citato %s" % os.path.basename(r))
    if macs:
        return "mac", "; ".join(macs[:2]), doubts
    return "principale", None, doubts


def classify(job, home, scan_bodies=True):
    if job.get("run", {}).get("kind") == "command":
        return classify_command(job, home, scan_bodies)
    return classify_agent(job, home)


UNREAD_NOTE_RE = re.compile(r"^file \S+ non trovato su questa macchina")


def unverified(res, details):
    """Main-node jobs whose script was not found here and that no override settles: [(id, note)]."""
    out = []
    for j, (host, _r, doubts, ov) in zip(res, details):
        if host == "principale" and not ov:
            out += [(j.get("id", ""), d) for d in doubts if UNREAD_NOTE_RE.match(d)]
    return out


def _resolve(p, root, cwd=None):
    """Path p on a machine whose $HOME is root; None when it holds a variable or is relative without a cwd."""
    p = portable(p).replace("${HOME}", "$HOME")
    if p == "$HOME" or p.startswith("$HOME/"):
        p = root + p[len("$HOME"):]
    if "$" in p or "`" in p:
        return None
    if not os.path.isabs(p):
        return os.path.join(cwd, p) if cwd else None
    return p


# A cited path that is a pattern or a placeholder, not a file: `*.md`, `<id>`, `AAAA-MM-GG`, `$VAR`, `...`
PLACEHOLDER_RE = re.compile(r"[*?<>{}\[\]$`]|AAAA|\.\.\.|…")


def _cited(text):
    """Home paths cited in free text (an argument, a prompt), without closing punctuation, placeholders left out."""
    out = []
    for m in PROMPT_PATH_RE.finditer(text):
        if text[m.end():m.end() + 1] in tuple("<*{[$`"):
            continue  # the path goes on with a placeholder (`~/.cache/<id>/x`): not one file
        p = m.group(0).rstrip(".:")
        rel = home_rel(p)
        if rel and not PLACEHOLDER_RE.search(rel):
            out.append(p)
    return out


def spent_once(job, now=None):
    """True for a paused one-shot job whose time is past: the scheduler never runs it again, so the node needs
    nothing it names. A paused recurring job can be resumed, so it still counts."""
    sch = job.get("schedule") or {}
    if not job.get("paused") or sch.get("kind") != "at":
        return False
    try:
        at = datetime.datetime.fromisoformat(str(sch.get("at")).replace("Z", "+00:00"))
    except ValueError:
        return False
    if at.tzinfo is None:
        at = at.replace(tzinfo=datetime.timezone.utc)
    return at <= (now or datetime.datetime.now(datetime.timezone.utc))


def check_root(jobs, root, cited=False):
    """-> (number of principale jobs checked, [(id, name, what, path)] missing once $HOME is root).

    Without `cited`: command jobs only, the files that start them (argv[0], cwd, scripts of shells/interpreters).
    With `cited`: also every home path an argument of those commands names, and every home path a main-node agent
    prompt names (patterns and placeholders left out). Redirect targets and `VAR=value` are never required."""
    n, missing = 0, []
    for j in jobs:
        run = j.get("run") or {}
        if j.get("host") != "principale" or spent_once(j):
            continue
        if run.get("kind") != "command":
            if cited and isinstance(run.get("prompt"), str):
                n += 1
                for p in dict.fromkeys(_cited(run["prompt"])):
                    r = _resolve(p, root)
                    if r and not os.path.exists(r):
                        missing.append((j.get("id", ""), j.get("name", ""), "cited in prompt", r))
                    elif r and os.path.isfile(r) and DOC_RE.search(r):
                        # a file the prompt says to follow (BRIEF.md): what it cites is needed on the node as well
                        body = file_text(r)
                        for q in dict.fromkeys(_cited(body or "")):
                            rq = _resolve(q, root)
                            if rq and not os.path.exists(rq):
                                missing.append((j.get("id", ""), j.get("name", ""), "cited in " + os.path.basename(r), rq))
            continue
        n += 1
        argv = run.get("argv") or []
        cwd = _resolve(run["cwd"], root) if run.get("cwd") else None
        seen = set()

        def need(what, p, kind=os.path.exists, rel_ok=False):
            r = _resolve(p, root, cwd if rel_ok else None)
            if r is None or r in seen:
                return
            seen.add(r)
            if not kind(r):
                missing.append((j.get("id", ""), j.get("name", ""), what, r))

        if cwd is not None:
            need("cwd", run["cwd"], os.path.isdir)
        if argv and "/" in argv[0]:
            need("argv[0]", argv[0], rel_ok=True)
        facts = facts_of(argv)
        for i, f in enumerate(facts):
            if f.assigned:
                continue
            top = i == len(facts) - 1  # the job's own command: relative paths are relative to its cwd
            if "/" in f.word:
                need("command", f.word, rel_ok=top)
            if f.script and (f.base in SHELLS or f.base in INTERPRETERS):
                need("script of %s" % f.base, f.script, rel_ok=top)
            if cited and not f.inline and not f.wrapper and f.base not in SKIP_ARGS:
                for a in f.args:
                    for p in _cited(a):
                        need("cited", p)
    return n, missing


def main_check(src, root, cited=False):
    with open(src) as f:
        jobs = json.load(f)
    n, missing = check_root(jobs, os.path.abspath(root), cited)
    for jid, name, what, path in missing:
        print("MISSING %-8s %-16s %s  (%s)" % (jid[:8], what, path, name[:50]))
    print("%d principale %sjobs, %d missing paths in %d jobs (root %s)"
          % (n, "" if cited else "command ", len(missing), len({m[0] for m in missing}), root))
    sys.exit(1 if missing else 0)


def load_overrides(path):
    with open(path) as f:
        data = json.load(f)
    for k, v in data.items():
        if not isinstance(v, dict) or v.get("host") not in HOSTS:
            raise SystemExit("bad override for %s: host must be one of %s" % (k, HOSTS))
    return data


def find_override(overrides, job_id):
    if job_id in overrides:
        return overrides[job_id]
    hits = [k for k in overrides if len(k) >= 8 and job_id.startswith(k)]
    return overrides[hits[0]] if len(hits) == 1 else None


def migrate(jobs, home=None, overrides=None, scan_bodies=True, manifest=None):
    """-> (migrated jobs, details) where details[i] = (host, reason, doubts, overridden). manifest: the manifest of the
    main jobs, whose repo/dir/file/cred lines say what goes to the node outside the synced folders."""
    home = home or os.path.expanduser("~")
    overrides = overrides or {}
    TRAVELS[:] = read_travels(manifest) if manifest else []
    REPLACED.clear()
    REPLACED.update(find_replaced(home))
    res, details = [], []
    for j in jobs:
        host, reason, doubts = classify(j, home, scan_bodies)
        ov = find_override(overrides, j.get("id", ""))
        if ov:
            host, reason = ov["host"], ov.get("host_reason") or reason
        n = dict(j)
        n.pop("host_reason", None)
        n["host"] = host
        if reason and (host == "mac" or ov):
            n["host_reason"] = reason
        n["run"] = rewrite(j["run"], host == "principale")
        res.append(n)
        details.append((host, reason, doubts, bool(ov)))
    unused = [k for k in overrides if not any(find_override({k: 1}, j.get("id", "")) for j in jobs)]
    if unused:
        raise SystemExit("overrides for unknown job ids: %s" % ", ".join(unused))
    return res, details


# ---------------------------------------------------------------------------------------------
# Safety and CLI
# ---------------------------------------------------------------------------------------------

def is_live_jobs_file(path):
    """True for the live scheduler file: a jobs.json inside a jarvis-channels folder, or $JARVIS_CHANNELS_HOME/jobs.json."""
    real = os.path.realpath(path)
    if os.path.basename(real) == "jobs.json" and any(p.lower() == "jarvis-channels" for p in real.split(os.sep)[:-1]):
        return True
    home = os.environ.get("JARVIS_CHANNELS_HOME")
    return bool(home) and real == os.path.realpath(os.path.join(home, "jobs.json"))


def print_report(res, details):
    for j, (host, reason, _d, ov) in zip(res, details):
        print("%-10s %-8s %-9s %s%s" % (j.get("id", "")[:8], host, j["run"].get("kind", ""), j.get("name", "")[:60],
                                       ("  [%s%s]" % (reason, ", override" if ov else "")) if reason else
                                       ("  [override]" if ov else "")))
    print("\ndoubtful:")
    nd = 0
    for j, (_h, _r, doubts, _o) in zip(res, details):
        for d in doubts:
            nd += 1
            print("  %-8s %-8s %s: %s" % (j.get("id", "")[:8], _h, j.get("name", "")[:50], d))
    print("  (%d notes)" % nd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("--out")
    ap.add_argument("--check-root", metavar="DIR",
                    help="check an already migrated file against a home at DIR (no --out)")
    ap.add_argument("--cited", action="store_true",
                    help="with --check-root: also the home paths named by arguments and by main-node agent prompts")
    ap.add_argument("--force", action="store_true",
                    help="write even when main-node jobs run a script that could not be read here")
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--overrides")
    ap.add_argument("--no-scan-bodies", action="store_true",
                    help="do not read script files: a job is Mac-only only if its own command line says so")
    ap.add_argument("--home", help="home used to read script bodies (default: the current one)")
    ap.add_argument("--manifest", help="docs/principale-manifest.txt: a path its repo/dir/file/cred lines carry to the node "
                                       "does not pin a job to the Mac")
    a = ap.parse_args()
    if a.check_root:
        if a.out:
            sys.exit("--check-root reads a migrated file and writes nothing: drop --out")
        main_check(a.src, a.check_root, a.cited)
    if not a.out:
        sys.exit("--out is required")
    if os.path.realpath(a.out) == os.path.realpath(a.src):
        sys.exit("refusing to overwrite the input")
    if is_live_jobs_file(a.out):
        sys.exit("refusing to write the live jobs.json")
    with open(a.src) as f:
        jobs = json.load(f)
    if not isinstance(jobs, list):
        sys.exit("expected a JSON list of jobs")
    res, details = migrate(jobs, a.home, load_overrides(a.overrides) if a.overrides else None,
                           not a.no_scan_bodies, a.manifest)
    bad = unverified(res, details)
    for jid, note in bad:
        print("UNVERIFIED %s principale%s: %s" % (jid[:8], " (forced)" if a.force else "", note), file=sys.stderr)
    if bad and not a.force:
        sys.exit("%d main-node jobs run a script this machine cannot read: nothing written "
                 "(restore the file, add an override for the id, or pass --force)" % len(bad))
    tmp = a.out + ".tmp"
    with open(tmp, "w") as f:
        json.dump(res, f, ensure_ascii=False, indent=2)
    os.replace(tmp, a.out)
    n_mac = sum(1 for j in res if j["host"] == "mac")
    print(f"{len(res)} jobs: principale {len(res) - n_mac}, mac {n_mac} -> {a.out}")
    if a.report:
        print_report(res, details)


if __name__ == "__main__":
    main()
