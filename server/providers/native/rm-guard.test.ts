/**
 * What the rm guard reads by itself. The commands write `r\m`, which the shell
 * runs as rm and the text guard underneath (the "floor") does not see: a refusal
 * here is the parser's own. Commands are only judged, never run.
 * @covers RT-07, RT-12
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createdByCommand, rmGuardRefusal } from "./rm-guard";

const PROJECT = "/srv/guard/project";
// No "rm" in the name: the proof masks what it cleared, then looks for the word.
const kept = realpathSync(mkdtempSync("/tmp/guard-kept-"));
afterAll(() => rmSync(kept, { recursive: true, force: true }));

const REASONS = { root: "radice", forced: "ricorsivo", unresolved: "bersaglio", opaque: "nome non letterale", unparsed: "analizzare" };
type Verdict = keyof typeof REASONS | null;

/** Each command with the reason it is refused for, `null` when it may run. */
function judged(title: string, cases: Array<[string, Verdict]>) {
  describe(title, () => {
    for (const [command, verdict] of cases) test(`${verdict ?? "allowed"}: ${command}`, () => {
      const refusal = rmGuardRefusal(command, { cwd: PROJECT, createdPaths: new Set() });
      if (verdict) expect(refusal).toContain(REASONS[verdict]);
      else expect(refusal).toBeNull();
    });
  });
}
const raw = String.raw;

judged("behind every launcher", ["sudo", "doas", "env", "nohup", "nice", "ionice", "timeout 5", "gtimeout 5", "command", "builtin", "exec", "stdbuf -oL", "setsid", "caffeinate", "taskpolicy", "chrt 1", "flock /tmp/l", "unbuffer", "watch"]
  .map((launcher) => [raw`${launcher} r\m -rf src`, "forced"]));

judged("options", [
  // GNU takes any prefix of a long option.
  ...["--interactive", "--verbose", "--dir", "--one-file-system", "--preserve-root", "--help", "--version", "--interactive=never", "--verb", "-i", "-idv"].map((o): [string, Verdict] => [raw`r\m ${o} src`, null]),
  ...["--recursive", "--rec", "--r", "--force", "--no-preserve-root", "-r", "-x", "-ir"].map((o): [string, Verdict] => [raw`r\m ${o} src`, "forced"]),
  [raw`r\m -- -rf src`, null],
  [raw`r\m -rf -- src`, "forced"],
  [raw`r\m -rf -- /tmp/a`, null],
  [raw`r\m -r /tmp/{a,b}`, null],
  [raw`r\m -{r,f} /tmp/a`, "unresolved"],
  [raw`r\m {-r,/tmp/b} /tmp/a`, "unresolved"],
  [raw`r\m - /tmp/a`, null],
  [raw`r\m -r -`, "forced"],
  [raw`r\m -r '' /tmp/a`, null],
  [raw`r\m -*`, "unresolved"],
  [raw`r\m -f -- -*`, "forced"],
  [raw`r\m -f src/*`, "forced"],
  [raw`r\m -f /tmp/a/*`, null],
]);

judged("the folder the command is in", [
  [raw`cd /tmp/a && r\m -rf b`, null],
  [raw`cd -P /tmp/a && r\m -rf b`, null],
  [raw`cd -LP /tmp/a && r\m -rf b`, null],
  [raw`cd x-P /tmp/a && r\m -rf b`, "forced"],
  [raw`cd /tmp/a && cd c && r\m -rf b`, null],
  [raw`cd /tmp/a && cd - && r\m -rf b`, "forced"],
  [raw`cd /tmp/a && popd && r\m -rf b`, "forced"],
  [raw`pushd /tmp/a && r\m -rf b`, null],
  [raw`cd && r\m -rf b`, "forced"],
  [raw`cd /tmp/a; if ls; then ls; fi; r\m -rf b`, null],
  [raw`if ls; then cd /tmp/a; fi; r\m -rf b`, "forced"],
  [raw`(cd /tmp/a); r\m -rf b`, "forced"],
  [raw`cd /tmp/a; (cd /srv); r\m -rf b`, null],
  [raw`cd /tmp/a && env r\m -rf b`, null],
  [raw`cd /tmp/a && env -C x r\m -rf b`, "forced"],
  [raw`cd /tmp/a && env --chdir=/ r\m -rf b`, "forced"],
]);

judged("code handed to a shell", [
  [raw`bash -c 'r\m -rf src'`, "forced"],
  [raw`bash -ec 'r\m -rf src'`, "forced"],
  [raw`bash -c -- 'r\m -rf src'`, "forced"],
  [raw`bash -c - 'r\m -rf src'`, "forced"],
  [raw`bash --norc -c 'r\m -rf src'`, "forced"],
  [raw`bash --rcfile x -c 'r\m -rf src'`, "forced"],
  [raw`bash --init-file x -c 'r\m -rf src'`, "forced"],
  [raw`bash -o pipefail -c 'r\m -rf src'`, "forced"],
  // The first operand is then the name of a script.
  [raw`bash -x 'r\m -rf src'`, null],
  [raw`bash - 'r\m -rf src'`, null],
  [raw`bash -e -- -c 'r\m -rf src'`, null],
  [raw`bash -s a <<< 'r\m -rf src'`, "forced"],
  ["bash <<'X'\nr\\m -rf src\nX", "forced"],
  ["cat <<'X'\nr\\m -rf src\nX", null],
  [raw`source /dev/stdin <<< 'r\m -rf src'`, "forced"],
  ["source rm.sh", null],
  ["source $X/rm.sh", "unresolved"],
  [raw`eval 'r\m' -rf src`, "forced"],
  ["eval ls -la", null],
  ["eval echo rm $X", "unresolved"],
  ["eval $X -rf /etc", "opaque"],
  ["cat rm.txt | sh", "unresolved"],
  ["cat rm.txt | (sh)", "unresolved"],
  ["cat rm.txt | sh -s x", "unresolved"],
  ["cat rm.txt | source /dev/stdin", "unresolved"],
  ["cat rm.txt | sh run.sh", null],
  ["cat rm.txt | sh -c ls", null],
  ["cat rm.txt | cat", null],
  ["sh rm.sh | cat", null],
  ["cat a.txt | sh", null],
]);

judged("env -S", [
  [raw`env -S 'r\m -rf src'`, "forced"],
  [raw`env -vS 'r\m -rf src'`, "forced"],
  [raw`env -S'r\m -rf' src`, "forced"],
  [raw`env --split-string='r\m -rf src'`, "forced"],
  [raw`env --split-string 'r\m -rf src'`, "forced"],
  [raw`env -S 'r\m -r' /tmp/a`, null],
  ["env -S 'echo rm' $X", "unresolved"],
  ["env -S ls $X", null],
]);

judged("find", [
  ["find /tmp/a -delete", null],
  ["find src -delete", "forced"],
  ["find -delete", "forced"],
  ["find / -delete", "root"],
  ["find $D -delete", "unresolved"],
  ["find /tmp/a* -delete", null],
  ["find src* -delete", "forced"],
  ["cd /tmp/a && find . -delete", null],
  ["find src -empty -delete", null],
  ["find -L /tmp/a -delete", "unresolved"],
  ["find -L /tmp/a -empty -delete", null],
  [raw`find /tmp/a -exec r\m -rf {} /etc \;`, "forced"],
  [raw`find /tmp/a -exec r\m -rf {} / \;`, "root"],
  [raw`find /tmp/a -exec r\m -rf {} $X \;`, "unresolved"],
  [raw`find /tmp/a -execdir r\m -rf {} b \;`, "forced"],
  [raw`cd /tmp/a && find /tmp/a -execdir r\m -rf {} b \;`, "forced"],
]);

judged("wherever the shell runs code", [
  raw`select x in a; do r\m -rf src; done`, raw`for ((i=0;i<3;i++)); do r\m -rf src; done`, raw`for ((i=$(r\m -rf src);i<3;i++)); do ls; done`,
  raw`case x in $(r\m -rf src)) ls;; esac`, raw`case x in a) r\m -rf src;; esac`, raw`coproc r\m -rf src`, raw`f() { r\m -rf src; }; f`,
  raw`f() { ls; } > $(r\m -rf src)`, raw`while r\m -rf src; do ls; done`, raw`until ls; do r\m -rf src; done`, raw`if ls; then ls; else r\m -rf src; fi`,
  raw`{ r\m -rf src; }`, raw`x=$(r\m -rf src)`, raw`x=($(r\m -rf src))`, raw`declare x=($(r\m -rf src))`, raw`ls > $(r\m -rf src)`, raw`[[ $(r\m -rf src) ]]`, raw`(( $(r\m -rf src) ))`,
].map((command) => [command, "forced"]));

judged("a command nobody can name", [
  ["$X -rf /etc", "opaque"],
  ["$X -la", null],
  ["env $X -rf /etc", "opaque"],
  ["env $X -la", null],
  ["ssh h $X -rf /etc", "opaque"],
  ["ssh h '$X -rf /etc'", "opaque"],
  [raw`ssh h <<< 'r\m -rf /srv/x'`, "forced"],
  [raw`nice ssh h 'r\m -rf /srv/x'`, "forced"],
  [`ssh h "ls 'x"`, "unparsed"],
  ["ssh h ls", null],
]);

judged("an rm the floor refuses and the proof clears", [
  ["git rm -r --cached src", null],
  ["git rm -r src", "forced"],
  ["git rm -r -- --cached", "forced"],
  ["git commit -m 'rm -rf x'", "forced"],
  ["npm rm -g lodash", null],
  ["npm rm -rf x", "forced"],
  [`cd ${kept} && rm -rf a`, null],
  [`cd ${kept} && rm -rf a && rm -rf b`, null],
  [`cd ${kept} && rm -rf a; rm -rf b`, "forced"],
  [`cd ${kept}; rm -rf a`, "forced"],
  [`cd ${kept} || rm -rf a`, "forced"],
  [`cd ${kept} | rm -rf b`, "forced"],
  [`cd ${kept}/none && rm -rf a`, "forced"],
  ["rm -rf {/tmp/a,-x}", "unresolved"],
  ["rm -rf /tmp/a '", "unparsed"],
]);

describe("what a command sets out to create", () => {
  const cases: Array<[string, string[]]> = [
    ["mkdir a b", ["a", "b"]],
    ["mkdir -m 755 a --mode 700 b", ["a", "b"]],
    ["git worktree add -b x w main", ["w"]],
    ["(cd s; mkdir t); mkdir u", ["s/t", "u"]],
    ["nice mkdir k", ["k"]],
    [raw`r\m -rf /; mkdir q`, ["q"]],
    ["find . -delete; mkdir z", ["z"]],
    ["git status; touch q; echo mkdir k; mkdir $X", []],
  ];
  for (const [command, made] of cases) test(command, () => {
    expect(createdByCommand(command, PROJECT)).toEqual(made.map((path) => `${PROJECT}/${path}`));
  });
});
