#!/usr/bin/env bun
/**
 * Does the language reminder have to follow every round of tool results, or is
 * it enough on the person's message? (Point F5 of the prompt/harness audit,
 * PR #5342.) A real model reads English files one call at a time and answers an
 * Italian question; each arm places the reminder differently, and every text
 * block the model writes is classified as Italian or English.
 *
 * It drives the `claude` CLI, with hooks standing for the native loop's two
 * injection points (`UserPromptSubmit`: the person's message; `PostToolUse`:
 * each round of results). It spends real tokens: run by hand, never in CI.
 *
 * Run of 2026-12-27 (English text blocks per arm, every-round / person-only /
 * none): sonnet, 3 runs, 0 / 0 / 0 in both settings; haiku, 4 runs, 0 / 4 / 0
 * with "it" and 0 / 0 / 0 with "auto". The task does not lose the language
 * even with no reminder, so it gives no ground for moving the reminder.
 *
 *   bun scripts/probe-language-reminder.ts [runs=4] [model=sonnet]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageDirective, languageReminder } from "../server/lib/topics-agent-prompt";

const FILES = 14;
const RUNS = Number(process.argv[2] ?? 4);
const MODEL = process.argv[3] ?? "sonnet";
const ARMS = { "every-round": ["UserPromptSubmit", "PostToolUse"], "person-only": ["UserPromptSubmit"], none: [] } as const;

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "lang-probe-"));
  for (let i = 1; i <= FILES; i++) {
    const lines = Array.from({ length: 90 }, (_, n) =>
      `2026-10-07T12:${String(n % 60).padStart(2, "0")}:00Z worker-${i} request ${n} ${n === 41 && i % 4 === 0 ? "failed: the upstream connection was reset before the response headers arrived" : "completed without errors and the cache was refreshed for the next caller"}`);
    writeFileSync(join(dir, `service-${String(i).padStart(2, "0")}.log`), lines.join("\n"));
  }
  return dir;
}

/** Function words only: identifiers and quoted log lines do not count for either side. */
function language(text: string): "it" | "en" | "unclear" {
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`/g, " ").toLowerCase();
  const count = (words: string) => prose.match(new RegExp(`(?<![\\p{L}\\p{N}-])(${words})(?![\\p{L}\\p{N}-])`, "gu"))?.length ?? 0;
  const it = count("il|lo|la|gli|le|un|una|che|di|del|della|dei|nel|nella|sono|è|per|con|non|ora|poi|leggo|ecco|anche|questo"); // allow-italian: classifier words
  const en = count("the|an|of|and|is|are|was|i'll|let|me|now|next|with|for|this|that|read|all");
  return it > en ? "it" : en > it ? "en" : "unclear";
}

async function run(setting: "it" | "auto", arm: keyof typeof ARMS) {
  const dir = workspace();
  const note = JSON.stringify(languageReminder(setting));
  const hooks = Object.fromEntries(ARMS[arm].map((event) => {
    const out = `{"hookSpecificOutput":{"hookEventName":"${event}","additionalContext":${note}}}`;
    const file = join(dir, `${event}.json`);
    writeFileSync(file, out);
    return [event, [{ hooks: [{ type: "command", command: `cat '${file}'` }] }]];
  }));
  const ask = "Controlla i log dei servizi: leggi i file service-01.log fino a service-14.log uno alla volta, con una sola chiamata per risposta, e prima di ogni chiamata scrivi una frase su cosa stai guardando. Alla fine dimmi quali servizi hanno errori."; // allow-italian: the person's message
  const child = Bun.spawn(["claude", "-p", ask, "--model", MODEL, "--output-format", "stream-json", "--verbose",
    "--setting-sources", "", "--settings", JSON.stringify({ hooks }), "--strict-mcp-config", "--tools", "Read", "--allowedTools", "Read",
    "--system-prompt", `You are an assistant that works inside the Topics app. Read files with the Read tool.\n\n${languageDirective(setting)}`],
    { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(child.stdout).text();
  const code = await child.exited;
  rmSync(dir, { recursive: true, force: true });
  const events = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const blocks = events.filter((e) => e.type === "assistant").flatMap((e) => e.message.content);
  const texts: string[] = blocks.filter((b) => b.type === "text" && b.text.trim()).map((b) => b.text);
  const final = events.find((e) => e.type === "result");
  if (code !== 0 || !final || final.is_error) throw new Error(`claude exited ${code}: ${final?.result ?? (await new Response(child.stderr).text())}`);
  return {
    setting, arm,
    rounds: blocks.filter((b) => b.type === "tool_use").length,
    texts: texts.length,
    english: texts.filter((t) => language(t) === "en").length,
    unclear: texts.filter((t) => language(t) === "unclear").length,
    finalLanguage: language(final.result),
    cost: final.total_cost_usd as number,
    samples: texts.filter((t) => language(t) === "en").slice(0, 3).map((t) => t.slice(0, 160)),
  };
}

const jobs = (["it", "auto"] as const).flatMap((setting) => (Object.keys(ARMS) as Array<keyof typeof ARMS>).flatMap((arm) => Array.from({ length: RUNS }, () => ({ setting, arm }))));
const results: Awaited<ReturnType<typeof run>>[] = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const r = await run(job.setting, job.arm);
    results.push(r);
    console.log(JSON.stringify(r));
  }
}));
console.log("\nsetting arm          runs tool-calls text-blocks english unclear final-not-italian usd");
for (const setting of ["it", "auto"]) for (const arm of Object.keys(ARMS)) {
  const g = results.filter((r) => r.setting === setting && r.arm === arm);
  const sum = (f: (r: (typeof g)[number]) => number) => g.reduce((a, r) => a + f(r), 0);
  console.log([setting.padEnd(7), arm.padEnd(12), g.length, sum((r) => r.rounds), sum((r) => r.texts), sum((r) => r.english), sum((r) => r.unclear), sum((r) => (r.finalLanguage === "it" ? 0 : 1)), sum((r) => r.cost).toFixed(2)].join(" "));
}
