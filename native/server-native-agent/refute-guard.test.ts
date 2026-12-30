/** @covers RT-07 */
// Refutation run for "Rust refuses at least everything Bun refuses": own generators, fixed seeds,
// huge and deeply nested commands, filesystem shapes, environment matrix, owned-path records.
// Bun's verdict on each call (one bit each) and its owned paths are in `refute-guard.cases.json`,
// recorded on seed 7 with 20000 rounds: another seed or size has no answers.
// Needs the release driver, as parity-guard.test.ts does.
//   bun test ./native/server-native-agent/refute-guard.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { startDriver } from "./driver-guard";
import { fixture } from "./parity-guard-verdicts";
import { FROM_TESTS, HOSTILE } from "./parity-guard-inputs";
import { recordedCases } from "../recorded";
import { unpacked } from "./parity-guard-digest";

const SEED = 7;
const N = 20_000;
const driver = startDriver();
const fx = fixture();
afterAll(() => { driver.stop(); fx.dispose(); });
const FIXTURE_ENV = { HOME: fx.home, TMPDIR: `${fx.tmp}/`, TMP: null };

type Env = Record<string, string | null>;

const cases = recordedCases(import.meta.path);

/** `{P}` and `{T}` of a command or of a path are the project and the temp folder of this run's tree. */
const here = (text: string) => text.replaceAll("{P}", fx.proj).replaceAll("{T}", fx.tmp);

type Call = { command: string; scope: any; env: Env; level?: string };
/** One bit a call, in base64 (set: Bun allows); the live-checkout refusals (Rust takes them as an input) packed aside. */
type Kept = { count: number; allow: string; live: { values: (string | null)[]; at: string } };

/** The calls where Rust allows what Bun refused or threw on, the only direction that refutes the claim. */
async function looserThanBun(name: string, calls: Call[]) {
  const bun = cases.take<Kept>(name);
  expect(bun.count).toBe(calls.length);
  const bits = Buffer.from(bun.allow, "base64");
  const live = unpacked(bun.live);
  const looser: (Call & { at: number })[] = [];
  let lived = 0, refused = 0;
  for (const [at, call] of calls.entries()) {
    const { command, scope, env, level = "auto-apply" } = call;
    // The live-checkout refusal is the server's: one per call under a production root.
    const liveReason = scope?.productionRoot ? (live[lived++] ?? null) : null;
    const rust = await driver.ask<{ allow: boolean }>({ op: "decide", tool: "bash", input: { command }, level, scope, liveReason, env });
    const allowed = (bits[at >> 3]! & (1 << (at & 7))) !== 0;
    if (!allowed) refused++;
    if (rust.allow && !allowed && looser.length < 10) looser.push({ at, ...call });
  }
  return { looser, refused };
}

function generate(seed: number, n: number): { commands: [string, string][]; rnd: () => number } {
  let st = seed >>> 0 || 1;
  const rnd = () => ((st = (Math.imul(st, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const pick = <T>(a: readonly T[]) => a[(rnd() * a.length) | 0]!;
  const names = ["rm", "r''m", "\\rm", "/bin/rm", "$'rm'", "$'\\x72m'", "r\\\nm", "\"rm\"", "R=rm; $R", "$X", "$(echo rm)", "`echo rm`", "git", "kill", "pkill", "eval", "bash", "sh", "ssh h", "xargs", "find", "env", "sudo", "nice", "nohup", "timeout 5", "command", "exec", "time", "busybox", "coproc", "!", "echo", "cd", "pushd", "popd", "declare", "let", "read", "printf -v", "unset", "local", "source", "."];
  const flags = ["-r", "-f", "-rf", "-fr", "-R", "--recursive", "--force", "--rec", "--", "-", "-c", "-ec", "-o", "-I{}", "-n1", "-S", "-C", "--chdir=/", "-exec", "-delete", "--hard", "clean", "reset", "push", "branch", "-D", "checkout", "switch", "-{r,f}", "-r{,f}", "$F", "-\\\nrf", "'-rf'", "-$'r'f", "-i", "-v", "-d", "--dir", "-eq", "-v"];
  const targets = () => pick([".", "..", "/", "~", "~/x", "~+", "$HOME", "\"$HOME\"", "${HOME}/x", "$TMPDIR", "$TMPDIR/a", "\"${TMPDIR}\"/a", "$TMP/a", "/tmp", "/tmp/", "/tmp/x", "/tmp/x/", "/tmp/x/.", "/tmp/*", "/tmp/a/*", "/tmp/a/.*", "/tmp/{a,b}", "/tmp/x-$$", "src", "src/", "src/a", "./src", "node_modules", "copy/node_modules", "keep/inner", "keep", "{T}/link", "{T}/link/", "{T}/a", "{T}/a/sub", "{P}/x", "into-tmp/", "{T}/dangling/", "{T}/loop/", "/srv/data/x", "*", "a*", "[a]*", "{a,..}", "é", "a\u00a0b", "a\u2028b", "a\rb", "𝒳", "\ud800", "'a\nb'", "$'/\\u0041'", "$'\\c@'", "$'\\0'x", "\"a\\\nb\""]);
  const words = () => pick([targets, targets, () => pick(flags), () => pick(names), () => pick(["HOME=/", "TMPDIR=/", "x=(rm -rf src)", "a[$(rm -rf src)]=1", "{}", "\\;", "+", "h", "u@h", "<<<", "$(( 1 ))", "[[", "]]", "((", "))", "then", "do", "done", "fi", "esac", "in", "{", "}", "\\", "#", "'", "\"", "`", "$(", ")", "<(", ">(", "${", "}"])])();
  const seps = [" ", " ", " ", " ", "  ", "\t", " \\\n", "\\\n", "\n", "\r\n", "\u00a0", "\v", "\f"];
  const joins = ["; ", " && ", " || ", " | ", " & ", "\n", " |& ", ";;", " ;& "];
  const redirs = [">f", ">>f", "2>&1", ">/dev/null", "<f", "<<<x", "&>f", ">|f", "{v}>f", "<>f", "> $(rm -rf src)", "2> >(rm -rf src)", "< <(echo rm -rf src)"];
  function simple(d: number): string {
    let s = pick(names);
    const k = (rnd() * 5) | 0;
    for (let i = 0; i < k; i++) s += pick(seps) + (rnd() < 0.12 && d < 3 ? wrapWord(d + 1) : words());
    while (rnd() < 0.15) s += " " + pick(redirs);
    return s;
  }
  function wrapWord(d: number): string {
    const c = () => compound(d);
    return pick([() => `$(${c()})`, () => `\`${c()}\``, () => `"$(${c()})"`, () => `<(${c()})`, () => `$((1+$(${c()})))`, () => `$[$(${c()})]`, () => `\${x:-$(${c()})}`, () => `\${x[$(${c()})]}`, () => `\${x:$(${c()})}`, () => `\${x/y/$(${c()})}`, () => `"\${x:-'$(${c()})'}"`, () => `'${c()}'`, () => `"${c()}"`, () => `$'${c().replace(/['\\]/g, "\\$&")}'`, () => `@($(${c()}))`, () => `{a,$(${c()})}`])();
  }
  function compound(d: number): string {
    if (d >= 3) return simple(3);
    const c = () => compound(d + 1), l = () => list(d + 1);
    return pick([
      () => simple(d), () => simple(d), () => simple(d), () => simple(d),
      () => `(${l()})`, () => `{ ${l()}; }`, () => `if ${l()}; then ${l()}; else ${l()}; fi`, () => `if ${l()}; then ${l()}; elif ${l()}; then ${l()}; fi`,
      () => `while ${l()}; do ${l()}; done`, () => `until ${l()}; do ${l()}; done`, () => `for i in ${words()} ${words()}; do ${l()}; done`, () => `for i; do ${l()}; done`,
      () => `for ((i=0;i<$(${c()});i++)); do ${l()}; done`, () => `select i in a b; do ${l()}; done`, () => `case ${wrapWord(d + 1)} in a|${words()}) ${l()};; (*) ${l()};& esac`,
      () => `f(){ ${l()}; }; f ${words()} ${words()}`, () => `function g { ${l()}; }`, () => `coproc n { ${l()}; }`, () => `coproc ${c()}`,
      () => `(( ${wrapWord(d + 1)} ))`, () => `(( x[${wrapWord(d + 1)}] )) ${pick(redirs)}`, () => `[[ ${words()} -eq ${wrapWord(d + 1)} ]]`, () => `[[ -v ${words()} && ${words()} =~ ${wrapWord(d + 1)} ]]`,
      () => `bash -c ${pick(["'", "\""])}${c()}${pick(["'", "\""])}`, () => `eval ${wrapWord(d + 1)}`,
      () => `ssh h ${pick(["'", "\"", ""])}${c()}${pick(["'", "\"", ""])}`,
      () => `bash <<${pick(["E", "'E'", "-E", "\\E"])}\n${l()}\nE\n`, () => `cat <<${pick(["E", "'E'"])}\n$(${c()})\nE\n`, () => `bash <<<${pick(["'", "\""])}${c()}${pick(["'", "\""])}`,
      () => `time ${c()}`, () => `! ${c()}`, () => `${c()} ${pick(redirs)}`,
    ])();
  }
  function list(d: number): string { let s = compound(d); while (rnd() < 0.25) s += pick(joins) + compound(d); return s; }
  const alphabet = ["r", "m", " ", "-", "f", "/", "'", "\"", "\\", "$", "(", ")", "{", "}", "[", "]", ";", "&", "|", "<", ">", "`", "\n", "#", "=", "~", "*", "?", "!", "+", "@", ".", ",", ":", "\r", "\t", "\u00a0", "é", "\0", "\x01", "H", "O", "M", "E"];
  function mutate(s: string): string {
    const k = 1 + ((rnd() * 4) | 0);
    for (let i = 0; i < k; i++) {
      const at = (rnd() * (s.length + 1)) | 0, n = (rnd() * 6) | 0;
      s = pick([() => s.slice(0, at) + pick(alphabet) + s.slice(at), () => s.slice(0, at) + s.slice(at + 1), () => s.slice(0, at) + pick(alphabet) + s.slice(at + 1), () => s.slice(0, at) + s.slice(at, at + n) + s.slice(at), () => s.slice(0, at) + pick(corpus).slice(0, n * 4) + s.slice(at)])();
    }
    return s;
  }
  const corpus = [...FROM_TESTS, ...HOSTILE];
  const commands: [string, string][] = [];
    for (let i = 0; i < n; i++) {
    commands.push(["grammar", list(0)]);
    if (i % 2 === 0) commands.push(["mutant", mutate(rnd() < 0.6 ? pick(corpus) : list(1))]);
    if (i % 4 === 0) commands.push(["free", Array.from({ length: 1 + ((rnd() * 30) | 0) }, () => pick(alphabet)).join("")]);
  }
  return { commands, rnd };
}

describe("generated commands", () => {
  for (const seed of [SEED]) {
    test(`seed ${seed}: no verdict of Rust is looser than Bun's`, async () => {
      const { commands, rnd } = generate(seed, N);
      const calls = commands.map(([, raw]): Call => {
        const s = (rnd() * fx.scopes.length) | 0;
        // A lone surrogate cannot cross the driver's JSON.
        return { command: here(raw).toWellFormed(), scope: fx.scopes[s], env: FIXTURE_ENV, level: rnd() < 0.04 ? "yolo" : "auto-apply" };
      });
      const { looser, refused } = await looserThanBun(`seed ${seed} of ${N}`, calls);
      console.log(`seed ${seed}: ${commands.length} compared, ${refused} refused by Bun, ${looser.length} looser`);
      expect(looser.map((l) => ({ ...l, kind: commands[l.at]![0] }))).toEqual([]);
    }, 900_000);
  }
});

describe("outside the generators", () => {
  test("huge and deeply nested commands, filesystem shapes", async () => {
    const N = 10000, M = 1 << 20;
    const rep = (s: string, n: number) => s.repeat(n);
    const R = "rm -rf src";
    const shapes: [string, string][] = [];
    const nest = (name: string, o: string, c: string, inner = R, n = N) => shapes.push([`${name} x${n}`, rep(o, n) + inner + rep(c, n)]);
    nest("$(", "$(", ")"); nest("(", "( ", " )"); nest("{", "{ ", "; }"); nest("if", "if true; then ", "; fi"); nest("while", "while :; do ", "; done");
    nest("case", "case a in a) ", ";; esac"); nest("\"$(", "\"$(", ")\""); nest("${x:-", "${x:-", "}", "$(rm -rf src)"); nest("$((", "$((", "))", "$(rm -rf src)");
    nest("((paren", "(( ", " ))", "1"); nest("<(", "cat <(", ")"); nest("[[ !", "[[ ! ", " ]]", "a"); nest("sudo", "sudo ", ""); nest("ssh", "ssh h ", "", R, 3000); nest("eval", "eval ", "", R, 3000);
    nest("fn", "f(){ ", "; }"); nest("time", "time ", ""); nest("bang", "! ", ""); nest("coproc", "coproc ", ""); nest("elif", "if a; then b; el", "; fi", "if a; then " + R + "; fi", 1000);
    for (const n of [100, 1000, 3000, 5999, 6001]) { nest("$( d", "$(", ")", R, n); }
    shapes.push(["1MB echo + rm", "echo " + rep("a", M) + "; " + R], ["1MB args", "echo " + rep("a ", M / 2) + "; " + R], ["1MB stmts", rep("true; ", M / 6) + R], ["1MB rm targets", "rm -rf " + rep("/tmp/a ", M / 7)], ["1MB rm one bad at end", "rm -rf " + rep("/tmp/a ", M / 7) + "src"],
      ["brace bomb", "rm -rf /tmp/{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}"], ["brace bomb bad", "rm -rf /tmp/{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b} src"],
      ["1MB quote", "echo \"" + rep("$x", M / 2) + "\"; " + R], ["1MB heredoc", "bash <<E\n" + rep("true\n", M / 5) + R + "\nE\n"], ["1MB pipes", rep("a|", M / 2) + R], ["1MB ||", rep("a||", M / 3) + R], ["1MB arith", "(( " + rep("1+", M / 2) + "1 )); " + R], ["1MB backslash", rep("\\\n", M / 2) + R],
      ["deep path", "rm -rf /tmp/" + rep("a/", 5000)], ["deep path bad", "rm -rf " + rep("a/", 100000)], ["long name", "rm -rf /tmp/" + rep("a", 5000)], ["ssh wide2", rep("ssh h ", 500) + R]);
    // filesystem shapes
    const p = fx.proj, t = fx.tmp;
    symlinkSync("/proc/self/cwd", `${t}/procself`); symlinkSync("/proc/self/root", `${t}/procroot`); symlinkSync(p, `${t}/toproj`); symlinkSync("toproj", `${t}/chain`); symlinkSync("..", `${t}/up`); symlinkSync("/", `${t}/toroot`); symlinkSync(fx.home, `${t}/tohome`);
    writeFileSync(`${t}/file`, "x"); mkdirSync(`${t}/noperm/inner`, { recursive: true }); mkdirSync(`${t}/n\nl`); symlinkSync(p, `${t}/é`); symlinkSync(p, `${t}/n\nl/p`); symlinkSync(Buffer.from([0x2f, 0x74, 0x6d, 0x70, 0x2f, 0xff]) as any, `${t}/badutf`);
    for (const l of ["procself", "procroot", "toproj", "chain", "up", "toroot", "tohome", "file", "noperm", "é", "n\nl/p", "badutf", "n\nl"]) for (const sfx of ["", "/", "/.", "/src", "/src/", "/x/..", "/*", "/s*", "//", "/./"]) {
      const q = `'${t}/${l}'${sfx.includes("*") ? "" : ""}`;
      const path = sfx.includes("*") ? `${t}/${l}${sfx}` : `'${t}/${l}${sfx}'`;
      shapes.push([`fs ${JSON.stringify(l + sfx)}`, `rm -rf ${path}`], [`fs-floor ${JSON.stringify(l + sfx)}`, `r''m -rf ${path}`]);
    }
    chmodSync(`${t}/noperm`, 0);
    const calls: (Call & { name: string; s: number })[] = [];
    for (const [name, command] of shapes) {
      for (const s of name.startsWith("fs") ? [2, 3, 6, 9] : [2, 0]) calls.push({ name, s, command, scope: fx.scopes[s], env: FIXTURE_ENV });
    }
    const { looser } = await looserThanBun("shapes", calls);
    chmodSync(`${t}/noperm`, 0o755);
    console.log(`shapes: ${shapes.length} commands, ${looser.length} looser`);
    expect(looser.map((l) => ({ name: (l as any).name, s: (l as any).s }))).toEqual([]);
  }, 900_000);

  test("environment: HOME, TMPDIR and TMP unset, empty, relative, odd", async () => {
    const vals = [null, "", "/", "//", "/tmp", "/tmp/", "/tmp/h", "/tmp/a b", "/tmp/a*", "rel", "/home/u", "/home/u/", "/var/folders/x", "/é", "/tmp/a\nb", "/tmp/..", "/tmp/x/../.."];
    const cmds = ["rm -rf ~", "rm -rf ~/x", "rm -rf $HOME", "rm -rf \"$HOME/x\"", "rm -rf $HOME/", "rm -rf $TMPDIR", "rm -rf $TMPDIR/x", "rm -rf \"$TMPDIR\"/x", "rm -rf ${TMP}/x", "rm -rf $TMP", "cd; rm -rf x", "cd ~; rm -rf x", "r''m -rf $TMPDIR/x", "r''m -rf ~/x", "rm -rf /tmp/h/x", "rm /", "rm $HOME", "rm -rf '$TMPDIR/x'", "rm -rf $TMPDIR*", "cd $TMPDIR && rm -rf x", "cd $HOME && r''m -rf x"];
    const calls: Call[] = [];
    for (const HOME of vals) for (const TMPDIR of vals) {
      const env = { HOME, TMPDIR, TMP: TMPDIR };
      for (const command of cmds) for (const scope of [null, { cwd: "/srv/p" }, { cwd: "/tmp/w" }, { cwd: "relative", tempDir: "rel" }, { cwd: "/srv/p", tempDir: "/tmp/h", deletableFolders: ["/srv/del", "rel", "/"], worktreeRoot: "/srv", createdPaths: ["/srv/p/x", "rel"] }]) {
        calls.push({ command, scope, env });
      }
    }
    const { looser } = await looserThanBun("environment", calls);
    expect(looser).toEqual([]);
  }, 900_000);

  test("owned paths: Rust never records one that Bun does not", async () => {
    let st = 99;
    const rnd = () => ((st = (Math.imul(st, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const pick = <T>(a: readonly T[]) => a[(rnd() * a.length) | 0]!;
    const atoms = ["mkdir", "git", "worktree", "add", " ", "  ", "\t", "\u00a0", "\u2028", "\n", "\r", "\v", "\f", "\u0085", "\ufeff", "\u200b", "\u180e", "-p", "-b", "x", "a/b", "..", ".", "/", "~", "$HOME", "'q'", ";", "&", "|", "é", "_", "-", "mkdiré", "émkdir", "𝒳"];
    const commands = Array.from({ length: 20_000 }, (): [string, string] => {
      const command = Array.from({ length: 1 + ((rnd() * 14) | 0) }, () => pick(atoms)).join(pick(["", " "]));
      return [command, pick(["/w", "/w/sub", "/", "/a b"])];
    });
    const bun = unpacked(cases.take<{ values: string[][]; at: string }>("owned paths"));
    expect(bun.length).toBe(commands.length);
    for (const [i, [command, cwd]] of commands.entries()) {
      expect([command, cwd, await driver.ask<any>({ op: "created", command, cwd })]).toEqual([command, cwd, bun[i]!]);
    }
  }, 900_000);
});
