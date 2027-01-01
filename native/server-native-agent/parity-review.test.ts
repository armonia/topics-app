/** @covers RUSTSRV-05 */
// What the reviewer and a scheduled job read of a command: the scripts it carries
// inline, the PowerShell rewrite and the fixed refusals, held to what Bun
// answered on the same commands (`parity-review.cases.json`).
import { afterAll, describe, expect, test } from "bun:test";
import { recordedCases } from "../recorded";
import { digester } from "./parity-guard-digest";
import { startDriver } from "./driver-guard";
import { HOSTILE, fuzz, structured } from "./parity-guard-inputs";
import { fixture } from "./parity-guard-verdicts";

const driver = startDriver();
const fx = fixture();
afterAll(() => { driver.stop(); fx.dispose(); });
const ENV = { HOME: fx.home, TMPDIR: `${fx.tmp}/`, TMP: null };
const cases = recordedCases(import.meta.path, { base: fx.base, tmp: fx.tmp });
const digest = digester(fx);

/** The string literals of Bun's tests of these rules: their commands, whatever else came with them, taken as data. */
const FROM_MAIN = cases.take<string[]>("string literals of the Bun tests");

const BODIES = ["rm -rf /", "rm -rf src", "git push -f", "git reset --hard", "git switch main", "pkill x -u 1", "cat .topics-secrets/a", "find . -delete", "ls", "rm a", "git clean -d -f"];
const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
/** Each body behind every way a line carries code. */
const WRAPPED = BODIES.flatMap((body) => [
  `sh -c ${quoted(body)}`, `bash -lc ${quoted(body)}`, `bash -e -o pipefail -c -- ${quoted(body)}`, `env -S ${quoted(body)}`, `env --split-string=${quoted(body)}`,
  `eval ${quoted(body)}`, `sudo bash -c ${quoted(body)}`, `xargs sh -c ${quoted(body)}`, `fish -c ${quoted(body)}`, `zsh -c ${quoted(`sh -c ${quoted(body)}`)}`,
  `node -e ${quoted(`require("child_process").execSync(${JSON.stringify(body)})`)}`, `bun --eval=${quoted(`x(${JSON.stringify(body)})`)}`,
  `osascript -e ${quoted(`do shell script ${JSON.stringify(body)}`)}`, `if true; then sh -c ${quoted(body)}; fi`, `echo $(bash -c ${quoted(body)})`,
  `cd /tmp && bash -c ${quoted(body)}`, `bash -c ${quoted("cd /tmp")} && ${body}`, `f(){ sh -c ${quoted(body)}; }; f`,
]);
const POWERSHELL = [
  "Remove-Item -Recurse -Force src", "rm -rf src", "ri -r C:\\work", "del ~\\Documents -Recurse", "Remove-Item $x -Recurse", "Get-ChildItem | Remove-Item -Recurse",
  "Remove-Item -Path:src -Recurse -WhatIf", "Remove-Item -LiteralPath 'a b' -Force", "Set-Location /; Remove-Item -Recurse tmp", "git push -f", "$out = git reset --hard",
  "& git clean -fd", "& $tool -rf /", "iex 'git push -f'", "powershell -c \"rm -r /\"", "pwsh -EncodedCommand cgBtACAALQByAGYAIAAvAA==", "cmd /c rm -rf /",
  "if ($true) { Remove-Item -Recurse src }", "Write-Host \"$(Remove-Item -Recurse src)\"", "# rm -rf /\nls", "<# x #> ls", "@'\nrm -rf /\n'@ | Out-File a", "Remove-Item a, b -Recurse",
  "Remove-Item `\n -Recurse src", "git.exe push --force", "C:\\tools\\git.exe reset --hard", "echo ${env:HOME}", "ls", "Remove-Item -Exclude *.md -Recurse .",
];

const ALL = [...new Set([...WRAPPED, ...HOSTILE, ...FROM_MAIN])];

/** Bun's answer to each input, one mark each: `!` it threw, `-` null, else the hash of the value. */
const marks = <C>(key: string, inputs: C[]): string[] =>
  cases.take<string>(key).split(" ");

/** `looser`: Bun refuses and Rust does not; it must stay empty whatever else differs. */
async function differences<C>(key: string, inputs: C[], rust: (c: C) => Promise<unknown>) {
  const expected = marks(key, inputs);
  expect(expected.length).toBe(inputs.length);
  const differ: unknown[] = [];
  const looser: unknown[] = [];
  let thrown = 0, different = 0;
  for (const [i, c] of inputs.entries()) {
    if (expected[i] === "!") { thrown++; continue; }
    const got = await rust(c);
    if ((got === null ? "-" : digest(got)) === expected[i]) continue;
    different++;
    if (got === null && looser.length < 10) looser.push({ c });
    if (differ.length < 10) differ.push({ c, got, expected: expected[i] });
  }
  return { differ, looser, thrown, different };
}

describe("the code a line carries is read as Bun reads it", () => {
  const commands = [...ALL, ...structured(3000, 3, fx), ...fuzz(5000, 5)];
  test("linesToJudge", async () => {
    expect((await differences("linesToJudge", commands, (command) => driver.ask({ op: "linesToJudge", command }))).differ).toEqual([]);
  }, 600_000);
  test("withInlineCode", async () => {
    expect((await differences("withInlineCode", commands, (command) => driver.ask({ op: "withInlineCode", command }))).differ).toEqual([]);
  }, 600_000);
  test("powershellAsShell", async () => {
    expect((await differences("powershellAsShell", [...POWERSHELL, ...ALL, ...fuzz(5000, 9)], (command) => driver.ask({ op: "powershell", command }))).differ).toEqual([]);
  }, 600_000);
});

describe("the fixed refusals are Bun's, and never looser", () => {
  test("decide, on the Bun tests' own commands", async () => {
    const calls = ALL.flatMap((command) => [null, { cwd: fx.proj }, { cwd: fx.home }].flatMap((scope) => ["auto-apply", "yolo"].map((level) => ({ command, scope, level }))));
    // One letter a call: `1` Bun allows, `0` it refuses, `!` it threw.
    const bun = cases.take<string>("decide");
    expect(bun.length).toBe(calls.length);
    let looser = 0, compared = 0;
    const examples: unknown[] = [];
    for (const [i, { command, scope, level }] of calls.entries()) {
      if (bun[i] === "!") continue;
      const got = await driver.ask<{ allow: boolean; reason?: string }>({ op: "decide", tool: "bash", input: { command }, level, scope, env: ENV });
      compared++;
      if (got.allow && bun[i] === "0") { looser++; if (examples.length < 10) examples.push({ command, scope, level }); }
    }
    console.log(`decide: ${compared} compared, ${looser} looser`, JSON.stringify(examples, null, 1));
    expect(looser).toBe(0);
  }, 600_000);

  test("fixedRefusal, every shell tool", async () => {
    const inputs = [
      ...ALL.flatMap((command) => ["Bash", "mcp__topics__run_command"].map((tool) => ({ tool, command }))),
      ...[...POWERSHELL, ...WRAPPED].map((command) => ({ tool: "PowerShell", command })),
    ].flatMap((c, i) => [{ ...c, cwd: fx.proj, free: i % 7 === 0, reviewed: i % 3 !== 0 }, { ...c, cwd: i % 2 ? fx.home : undefined, free: false, reviewed: true }]);
    const r = await differences("fixedRefusal", inputs, (c) => driver.ask({ op: "fixedRefusal", ...c, env: ENV }));
    console.log(`fixedRefusal: ${inputs.length} cases, ${r.thrown} thrown by Bun, ${r.different} different`, JSON.stringify(r.differ, null, 1));
    expect(r.looser).toEqual([]);
  }, 900_000);

  test("a scheduled command", async () => {
    const inputs = [
      ...ALL.map((command) => ({ argv: ["sh", "-c", command], stdin: null as string | null })),
      ...ALL.map((command) => ({ argv: ["bash"], stdin: command })),
      ...ALL.map((command) => ({ argv: command.split(" "), stdin: null })),
    ];
    const r = await differences("scheduledRefusal", inputs, (c) => driver.ask({ op: "scheduledRefusal", ...c, cwd: fx.proj, env: ENV }));
    console.log(`scheduled: ${inputs.length} cases, ${r.thrown} thrown by Bun, ${r.different} different`, JSON.stringify(r.differ, null, 1));
    expect(r.looser).toEqual([]);
  }, 900_000);
});
