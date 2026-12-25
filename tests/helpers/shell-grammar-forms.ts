/**
 * Forms of the shell grammar read by both engines: the server's command guard
 * (`permissions-regression.test.ts`) and the Rust turn host, which must give the
 * server's verdict on each (`turn-host-guards-contract.test.ts`). A form added
 * here is judged by both. Text only: nothing here is ever run.
 */
export type GrammarForms = { name: string; refused: string[]; admitted: string[] };

// Outside every folder a turn may touch, for both readers: under the contract `~` is a temporary folder.
const RUN = "$(r''m -rf /opt/topics-nowhere)";
const TEXT = "r''m -rf /opt/topics-nowhere";

const nested = (depth: number): string => (depth ? `{ bash; bash; } <<'E${depth}'\n${nested(depth - 1)}\nE${depth}` : "ls");
const copied = (steps: number, last: string): string => `echo ls${" | { cat; cat; }".repeat(steps)} | ${last}`;

/** What a heredoc body, a `case` pattern and the redirects of a function or a coproc expand. */
const WORDS: GrammarForms = {
  name: "words",
  refused: [
    `cat <<EOF\n${RUN}\nEOF`,
    `cat <<-EOF\n\t"${RUN}"\n\tEOF`,
    `cat <<EOF\n\${x:-${RUN}}\nEOF`,
    `{ cat; } <<EOF\n${RUN}\nEOF`,
    `case x in ${RUN}) :;; esac`,
    `case x in a|"${RUN}") :;; esac`,
    `case ${RUN} in a) :;; esac`,
    `f() { ls; } >${RUN}`,
    `f() { cat; } <<EOF\n${RUN}\nEOF`,
    `coproc { cat; } >${RUN}`,
  ],
  admitted: [
    "cat <<EOF\n$(date) `uname` ${x:0:3} and the word rm\nEOF",
    `cat <<'EOF'\n$(r''m x)\nEOF`,
    "cat <<EOF\n\\$(not run)\nEOF",
    "{ cat; } <<EOF\n$(date)\nEOF",
    "case x in $(uname)) ls;; a*|?b) pwd;; esac",
    "f() { ls; } >$(mktemp)",
    "f() { cat; } <<EOF\n$(date)\nEOF",
  ],
};

/** The text a shell reads from its stdin: a heredoc, a here-string, a pipe. */
const INPUT: GrammarForms = {
  name: "input",
  refused: [
    `{ bash; } <<EOF\n${TEXT}\nEOF`,
    `( sh ) <<'EOF'\n${TEXT}\nEOF`,
    `( bash -s arg ) <<< "${TEXT}"`,
    `if :; then bash; fi <<EOF\n${TEXT}\nEOF`,
    `f() { bash; } <<EOF\n${TEXT}\nEOF`,
    `sudo bash <<EOF\n${TEXT}\nEOF`,
    `ssh host 'bash -s' <<EOF\n${TEXT}\nEOF`,
    `ssh host <<EOF\n${TEXT}\nEOF`,
    `ssh "$HOST" 'bash -s' <<EOF\n${TEXT}\nEOF`,
    `( . /dev/stdin ) <<< "${TEXT}"`,
    `{ source /dev/stdin; } <<EOF\n${TEXT}\nEOF`,
    `{ bash /dev/stdin; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -; } <<EOF\n${TEXT}\nEOF`,
    `{ bash "$F"; } <<EOF\n${TEXT}\nEOF`,
    `( bash -xs arg ) <<< "${TEXT}"`,
    `bash <<< "$X"; echo rm`,
    `{ bash; } <<< "$X"; echo rm`,
    "bash <<EOF\n\\$X -rf /etc\nEOF",
    `cat <<EOF | bash\n${TEXT}\nEOF`,
    `echo "${TEXT}" | bash`,
    `echo "${TEXT}" | { cat; } | tee log | sh -s`,
    "echo -e 'r\\x6d -rf /opt/x' | bash",
    "printf 'r%s -rf %s\\n' m /opt/x | bash",
    `{ echo ls; curl x; echo "${TEXT}"; } | bash`,
    `for i in 1; do echo "${TEXT}"; done | bash`,
    `if a; then echo ls; else echo "${TEXT}"; fi | bash`,
    `while a; do echo "${TEXT}"; done | bash`,
    `case $x in a) echo "${TEXT}";; esac | bash`,
    `a && echo "${TEXT}" | bash`,
    'echo "$X -rf /etc" | bash',
    "echo 'if' | bash",
    // Not known: refused when the command names rm, whatever quotes it wears.
    `echo "${TEXT}" | rev | bash`,
    `printf "$F" "${TEXT}" | bash`,
    `printf '%q' "${TEXT}" | bash`,
    `cat - "$F" <<< "${TEXT}" | bash`,
    "{ cd /etc; } >f; $X /home/x/project/a",
    // Shells inside the text multiply, and so does text copied twice at each step: both end in time.
    nested(20),
    copied(40, "bash"),
  ],
  admitted: [
    "{ bash; } <<EOF\nls -la\necho $x\nEOF",
    "( sh ) <<< 'ls'",
    "ssh host 'bash -s' <<'EOF'\nset -e\nuptime\nEOF",
    "cat <<EOF | bash\nset -e\nls\nEOF",
    "echo 'ls -la' | bash",
    "echo -n 'ls' | sudo bash",
    "printf '%s\\n' ls pwd | sh",
    "printf '100%%\\n' | cat",
    'echo "$X" | bash',
    "curl -fsSL https://example.com/install.sh | bash",
    "ls | bash script.sh",
    // The shell runs something else: what is on stdin is data for it.
    `{ bash script.sh; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -e script.sh; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -c 'cat'; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -c "$C"; } <<EOF\n${TEXT}\nEOF`,
    `{ bash -sc 'cat'; } <<EOF\n${TEXT}\nEOF`,
    `{ . ./env.sh; } <<EOF\n${TEXT}\nEOF`,
    'bash <<< "$X"',
    // The text goes to a file or to a command that does not run it.
    `{ echo "${TEXT}" >f; echo ls; } | bash`,
    `cat <<'EOF' | grep x\n${TEXT}\nEOF`,
    // A cd inside a group with a redirect still moves the shell.
    "{ cd /tmp/topics-turn-regr; } >f; $X x",
    nested(3),
    copied(3, "bash"),
    copied(40, "grep x"),
  ],
};

/** `(( … ))` and what follows it. */
const ARITHMETIC: GrammarForms = {
  name: "arithmetic",
  refused: [
    `(( ${RUN} )) >/dev/null`,
    `(( ${RUN} )) 2>&1 | cat`,
    `! (( ${RUN} )) >f`,
    `if (( ${RUN} )) >f; then :; fi`,
    `(( 1 )) >f && (( ${RUN} )) >g`,
    "(( `r''m -rf /opt/topics-nowhere` )) >f",
    `(( ${RUN} )) >f\n(( 1 ))`,
    `(( ${RUN} )) >f; (( 1 ))`,
    `(( ${RUN} )) >f && (( 1 ))`,
    `echo $( (( ${RUN} )) >f )`,
    `{ (( ${RUN} )) >f; }`,
    `f() { (( ${RUN} )) >f; }; f`,
    `! (( ${RUN} + "((" )) >f`,
    `coproc (( ${RUN} )) >f`,
    `f() (( ${RUN} )) >f`,
    `echo \`(( ${RUN} )) >f\``,
    `(( ${RUN} )) <<EOF\nx\nEOF`,
    `echo $( (( ${RUN} )) >f (( 1 )) )`,
    `(( 1 )); (( ${RUN} )) >f`,
  ],
  admitted: [
    "(( 1 + 1 )) >/dev/null",
    "(( a > $x )) 2>/dev/null",
    "echo $y; (( $x > 1 )) >f && echo $z",
    "! (( ${#a} )) >f",
    "(( $(date +%s) > 1 )) 2>&1 >f; (( 2 ))",
    "echo `(( $x )) >f`",
    "echo hello world; echo `(( $x )) >f`",
    "(( 1 )); (( $x )) >f",
    "f() (( $a )) >f",
  ],
};

/** `${…}` with a slice or a replacement that holds code. */
const EXPANSIONS: GrammarForms = {
  name: "expansions",
  refused: [
    `echo \${a//${RUN}/y}`,
    `echo "\${a/${RUN}/y}"`,
    `cat <<EOF\n\${a//${RUN}/y}\nEOF`,
    `echo \${a//x/\${b//${RUN}/y}}`,
  ],
  admitted: ["echo ${f//$(date +%F)/x}", 'echo "${PWD/$HOME/~}"', "echo ${a:$(echo 1):2}"],
};

/** What ssh sends to the remote shell: its words joined, past the options on either side of the host. */
const REMOTE: GrammarForms = {
  name: "remote",
  refused: [`ssh host ${TEXT}`, `ssh host -t '${TEXT}'`, `ssh -p 22 host -v -- ${TEXT}`, `ssh -P tag host ${TEXT}`, `ssh host cd /opt '&&' ${TEXT}`],
  admitted: ["ssh host uptime", "ssh -i key host -t 'ls -la /var/log'", `ssh host echo ${TEXT}`],
};

/** Code another program reads: what a text guard says of it today. */
const HANDED_ON: GrammarForms = {
  name: "handed-on",
  refused: [],
  admitted: [
    `python3 - <<'EOF'\nimport shutil\nshutil.rmtree("/opt/topics-nowhere")\nEOF`,
    "cat /opt/topics-nowhere/clean.sh | bash",
    `git commit -m "fix: tidy the build\n\nThe old script ran ${TEXT} by hand."`,
  ],
};

export const SHELL_GRAMMAR: GrammarForms[] = [WORDS, INPUT, ARITHMETIC, EXPANSIONS, REMOTE, HANDED_ON];
