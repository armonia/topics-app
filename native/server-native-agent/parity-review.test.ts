/** @covers RUSTSRV-05 */
// What the reviewer and a scheduled job read of a command: the scripts it carries
// inline, the PowerShell rewrite and the fixed refusals, against Bun's answers.
// `TOPICS_BUN_ROOT` names the checkout whose `server/` is the reference.
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { startDriver } from "./driver-guard";
import { HOSTILE, fuzz, structured } from "./parity-guard-inputs";
import { fixture } from "./parity-guard-verdicts";

const ROOT = realpathSync(process.env.TOPICS_BUN_ROOT ?? join(import.meta.dir, "../.."));
const { linesToJudge, inlineScripts } = await import(join(ROOT, "server/lib/inline-scripts.ts"));
const { withInlineCode } = await import(join(ROOT, "server/lib/shell-inline-code.ts"));
const { fixedRefusal } = await import(join(ROOT, "server/lib/permission-reviewer.ts"));
const { scheduledCommandRefusal } = await import(join(ROOT, "server/schedule/command-refusal.ts"));
const { powershellAsShell } = await import(join(ROOT, "server/lib/powershell-line.ts"));
const { decide } = await import(join(ROOT, "server/providers/native/permissions.ts"));

const driver = startDriver();
const fx = fixture();
afterAll(() => { driver.stop(); fx.dispose(); });
const ENV = { HOME: fx.home, TMPDIR: `${fx.tmp}/`, TMP: null };
for (const [k, v] of Object.entries(ENV)) { if (v === null) delete process.env[k]; else process.env[k] = v; }

/** Every string literal of the Bun tests of these rules: their commands, whatever else comes with them. */
const FROM_MAIN: string[] = [...new Set(["server/providers/native/permissions.test.ts", "server/providers/native/permissions-holes.test.ts", "server/providers/native/permissions-proof.test.ts", "server/providers/native/permissions-regression.test.ts", "server/providers/native/kill-guard.test.ts", "server/lib/inline-scripts.test.ts", "tests/helpers/shell-grammar-forms.ts", "tests/unit/shell-permissions.test.ts", "tests/unit/native-permissions-rm-temp.test.ts"].flatMap((file) => {
  const source = readFileSync(join(ROOT, file), "utf8");
  return [...source.matchAll(/"((?:\\.|[^"\\\n])*)"|`((?:\\[\s\S]|[^`\\$])*)`/g)].map((m) => {
    try { return JSON.parse(`"${m[1] ?? (m[2] ?? "").replaceAll("\n", "\\n").replace(/(?<!\\)"/g, "\\\"")}"`) as string; } catch { return m[1] ?? m[2] ?? ""; }
  }).map((s) => s.toWellFormed());
}))];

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

/** `looser`: Bun refuses and Rust does not; it must stay empty whatever else differs. */
async function differences(cases: unknown[], rust: (c: any) => Promise<unknown>, bun: (c: any) => unknown) {
  const differ: unknown[] = [];
  const looser: unknown[] = [];
  let thrown = 0, different = 0;
  for (const c of cases) {
    let expected: unknown;
    try { expected = bun(c); } catch { thrown++; continue; }
    const got = await rust(c);
    if (JSON.stringify(got) === JSON.stringify(expected)) continue;
    different++;
    if (got === null && expected !== null && looser.length < 10) looser.push({ c, expected });
    if (differ.length < 10) differ.push({ c, got, expected });
  }
  return { differ, looser, thrown, different };
}

describe("the code a line carries is read as Bun reads it", () => {
  const commands = [...ALL, ...structured(3000, 3, fx), ...fuzz(5000, 5)];
  test("linesToJudge", async () => {
    expect((await differences(commands, (command) => driver.ask({ op: "linesToJudge", command }), linesToJudge)).differ).toEqual([]);
  }, 600_000);
  test("withInlineCode", async () => {
    expect((await differences(commands, (command) => driver.ask({ op: "withInlineCode", command }), withInlineCode)).differ).toEqual([]);
  }, 600_000);
  test("powershellAsShell", async () => {
    expect((await differences([...POWERSHELL, ...ALL, ...fuzz(5000, 9)], (command) => driver.ask({ op: "powershell", command }), (command: string) => powershellAsShell(command).toWellFormed())).differ).toEqual([]);
  }, 600_000);
});

describe("the fixed refusals are Bun's, and never looser", () => {
  test("decide, on the Bun tests' own commands", async () => {
    let looser = 0, differ = 0, compared = 0;
    const examples: unknown[] = [];
    for (const command of ALL) for (const scope of [null, { cwd: fx.proj }, { cwd: fx.home }]) for (const level of ["auto-apply", "yolo"]) {
      let expected: { allow: boolean; reason?: string };
      try { expected = decide("bash", { command }, level, scope ?? undefined); } catch { continue; }
      const got = await driver.ask<{ allow: boolean; reason?: string }>({ op: "decide", tool: "bash", input: { command }, level, scope, env: ENV });
      compared++;
      if (got.allow && !expected.allow) looser++;
      else if (got.allow !== expected.allow || got.reason !== expected.reason) differ++;
      else continue;
      if (examples.length < 10) examples.push({ command, scope, level, got, expected });
    }
    console.log(`decide: ${compared} compared, ${looser} looser, ${differ} different`, JSON.stringify(examples, null, 1));
    expect(looser).toBe(0);
  }, 600_000);

  test("fixedRefusal, every shell tool", async () => {
    const cases = [
      ...ALL.flatMap((command) => ["Bash", "mcp__topics__run_command"].map((tool) => ({ tool, command }))),
      ...[...POWERSHELL, ...WRAPPED].map((command) => ({ tool: "PowerShell", command })),
    ].flatMap((c, i) => [{ ...c, cwd: fx.proj, free: i % 7 === 0, reviewed: i % 3 !== 0 }, { ...c, cwd: i % 2 ? fx.home : undefined, free: false, reviewed: true }]);
    const r = await differences(cases, (c) => driver.ask({ op: "fixedRefusal", ...c, env: ENV }),
      (c) => fixedRefusal({ toolName: c.tool, input: { command: c.command }, cwd: c.cwd }, { free: c.free, reviewed: c.reviewed }));
    console.log(`fixedRefusal: ${cases.length} cases, ${r.thrown} thrown by Bun, ${r.different} different`, JSON.stringify(r.differ, null, 1));
    expect(r.looser).toEqual([]);
  }, 900_000);

  test("a scheduled command", async () => {
    const cases = [
      ...ALL.map((command) => ({ argv: ["sh", "-c", command], stdin: null as string | null })),
      ...ALL.map((command) => ({ argv: ["bash"], stdin: command })),
      ...ALL.map((command) => ({ argv: command.split(" "), stdin: null })),
    ];
    const r = await differences(cases, (c) => driver.ask({ op: "scheduledRefusal", ...c, cwd: fx.proj, env: ENV }),
      (c) => scheduledCommandRefusal({ ...c, cwd: fx.proj }));
    console.log(`scheduled: ${cases.length} cases, ${r.thrown} thrown by Bun, ${r.different} different`, JSON.stringify(r.differ, null, 1));
    expect(r.looser).toEqual([]);
  }, 900_000);
});
