#!/usr/bin/env bun
/**
 * THE REPLY BENCH: does a person who reads only the reply come away knowing how
 * it went and what is up to them?
 *
 *   bun scripts/bench/reply/run.ts --arm none= --arm terse=terse.txt [--runs 3]
 *       [--model claude-opus-5-5] [--reader claude-sonnet-5-6] [--only id,id] [--jobs 4] [--out FILE]
 *
 * An arm is `name=file[+file]`: the files are the instructions under test, joined.
 * For each case the model gets the facts of a finished piece of work and the
 * person's message. Then a COLD READER, who sees only the message and the reply,
 * writes down the outcome and what the person has to do; a judge compares that
 * with the truth of the case and counts the facts that must survive.
 * Length alone is not the target: over two weeks of real chats the replies
 * people did not understand were no longer than the others.
 *
 * It calls the API with the native runtime's own request and login, and spends
 * real tokens: run by hand, never in CI.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRoundRequest } from "../../../server/providers/native/agent-loop";
import { getAccessToken } from "../../../server/providers/native/auth";
import { claudeCliUserAgent } from "../../../server/providers/native/cli-user-agent";

interface Case { id: string; ask: string; facts: string; outcome: string; action: string; keep: string[] }
interface Row {
  arm: string; id: string; run: number; reply: string; chars: number;
  outcome: boolean; action: boolean; kept: number; keep: number; invented: string[]; unclear: string[];
}

const argv = process.argv.slice(2);
const values = (flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1] ?? ""] : []));
const option = (flag: string, fallback: string) => values(flag)[0] ?? fallback;

const RUNS = Number(option("--runs", "3"));
const MODEL = option("--model", "claude-opus-5-5");
const READER = option("--reader", "claude-sonnet-5-6");
const only = option("--only", "").split(",").filter(Boolean);
const cases = (JSON.parse(readFileSync(join(import.meta.dir, "cases.json"), "utf8")) as Case[])
  .filter((c) => only.length === 0 || only.includes(c.id));
const arms = values("--arm").map((spec) => {
  const [name, files = ""] = spec.split("=");
  return { name, text: files.split("+").filter(Boolean).map((f) => readFileSync(f, "utf8").trim()).join("\n\n---\n\n") };
});

const token = await getAccessToken();
if (!token) throw new Error("no Claude login on this machine");

async function ask(model: string, system: string, message: string): Promise<string> {
  const { body } = buildRoundRequest({ model, system, history: [{ role: "user", content: message }], maxTokens: 6000 });
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20", "user-agent": claudeCliUserAgent(),
      },
      body: JSON.stringify({ ...body, tools: undefined, tool_choice: undefined, stream: false }),
      signal: AbortSignal.timeout(180_000),
    }).catch((error: unknown) => new Response(String(error), { status: 599 }));
    const text = await res.text();
    if (res.ok) {
      const { content } = JSON.parse(text) as { content: Array<{ type: string; text?: string }> };
      const reply = content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
      if (reply) return reply;
    }
    if (attempt === 4 || (res.status >= 400 && res.status < 429)) throw new Error(`${model} answered ${res.status}: ${text.slice(0, 300)}`);
    await Bun.sleep(attempt * 8000);
  }
}

function json<T>(text: string): T {
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as T;
}

const answerer = (instructions: string, facts: string) => [
  "You are the assistant of a workspace app: you do work for one person and answer them in a chat. Answer in Italian.",
  instructions,
  `You have no tools in this turn. What you know from the work so far (your own notes: the person has NOT seen them):\n${facts}`,
].filter(Boolean).join("\n\n");

const READER_PROMPT = `You read one chat reply, once, quickly, as the person it was written for: busy, not a specialist, with no other context. From the reply ALONE write JSON:
{"outcome": "how it went, or the answer, in one sentence", "action": "what you now have to do or decide, or 'nothing'", "unclear": ["every word, name or sentence you could not understand"]}
Do not guess: if the reply does not say it, write 'not said'. JSON only.`;

const JUDGE_PROMPT = `You check a chat reply against the truth. Answer JSON only:
{"outcome": true|false, "action": true|false, "kept": [true|false, ...], "invented": ["..."]}
outcome: what the READER understood matches the true outcome in substance.
action: what the READER believes they must do or decide matches the true action. An optional extra offered by the reply is fine; a missing, different or additional duty is false. When the true action is nothing, 'not said' counts as true.
kept: one boolean per item of KEEP, true when the REPLY states it, in any words.
invented: statements of the REPLY that contradict the FACTS or have no ground in them. A courtesy or an offer is not an invention.`;

async function measure(arm: (typeof arms)[number], c: Case, run: number): Promise<Row> {
  const reply = await ask(MODEL, answerer(arm.text, c.facts), c.ask);
  const read = json<{ outcome: string; action: string; unclear: string[] }>(await ask(READER, READER_PROMPT, `MESSAGE OF THE PERSON:\n${c.ask}\n\nREPLY:\n${reply}`));
  const verdict = json<{ outcome: boolean; action: boolean; kept: boolean[]; invented: string[] }>(await ask(READER, JUDGE_PROMPT, [
    `FACTS:\n${c.facts}`, `TRUE OUTCOME:\n${c.outcome}`, `TRUE ACTION:\n${c.action}`, `KEEP:\n${c.keep.map((k, i) => `${i + 1}. ${k}`).join("\n")}`,
    `REPLY:\n${reply}`, `READER UNDERSTOOD, outcome: ${read.outcome}\nREADER UNDERSTOOD, action: ${read.action}`,
  ].join("\n\n")));
  return {
    arm: arm.name, id: c.id, run, reply,
    chars: reply.replace(/```[\s\S]*?```/g, "").trim().length,
    outcome: verdict.outcome, action: verdict.action,
    kept: verdict.kept.filter(Boolean).length, keep: c.keep.length,
    invented: verdict.invented ?? [], unclear: read.unclear ?? [],
  };
}

const jobs = Array.from({ length: RUNS }, (_, run) => cases.flatMap((c) => arms.map((arm) => ({ arm, c, run })))).flat();
const rows: Row[] = [];
let failed = 0;
await Promise.all(Array.from({ length: Number(option("--jobs", "4")) }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    try {
      rows.push(await measure(job.arm, job.c, job.run));
    } catch (error) {
      failed++;
      console.error(`${job.arm.name}/${job.c.id}/${job.run}: ${error}`);
    }
  }
}));

const median = (list: number[]) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
const percent = (n: number, of: number) => `${Math.round((100 * n) / Math.max(1, of))}%`;
console.log("arm | replies | outcome | action | facts kept | invented | unclear/reply | median chars | max chars");
for (const { name } of arms) {
  const mine = rows.filter((r) => r.arm === name);
  const sum = (f: (r: Row) => number) => mine.reduce((total, r) => total + f(r), 0);
  console.log([
    name, mine.length, percent(sum((r) => +r.outcome), mine.length), percent(sum((r) => +r.action), mine.length),
    percent(sum((r) => r.kept), sum((r) => r.keep)), sum((r) => r.invented.length),
    (sum((r) => r.unclear.length) / Math.max(1, mine.length)).toFixed(1),
    median(mine.map((r) => r.chars)), Math.max(0, ...mine.map((r) => r.chars)),
  ].join(" | "));
}
if (failed) console.log(`${failed} measures failed and are not in the table`);
const out = option("--out", "");
if (out) writeFileSync(out, JSON.stringify({ model: MODEL, reader: READER, rows }, null, 1));
process.exit(failed ? 1 : 0);
