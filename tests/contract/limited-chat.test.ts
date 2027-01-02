/**
 * A copy made to be read, through the real turn: what the model of a limited
 * chat receives. The Messages API is a script served by this file; the parent's
 * rows are made by turns of the same engine.
 *
 * It needs `native/turn-host` built (`bash scripts/ensure-turn-host.sh`).
 *
 * @covers CHAT-FORK-07, CHAT-FORK-08
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "../e2e/helpers/fake-anthropic-api";
import { startTarget, type Target } from "./target";

const OWNED = ["OWNER-RULES", "OWNER-SKILL", "OWNER-CARD", "PROJECT-RULES", "OWNER-HOOK"];
const SCRIPTS: Record<string, FakeRound[]> = {
  // The command does not exist in the test shell: what counts is that the engine recorded it.
  price: [{ text: "I look at it.", tools: [{ name: "bash", input: { command: "echo RESULT-OF-THE-SEND; true jc s \"It costs 12 euro\"" } }, { name: "bash", input: { command: "echo ONLY-A-LOOKUP" } }] }, { text: "Answered." }],
  spawn: [{ tools: [{ name: "spawn_agent", input: { prompt: "SCEN:child do it", run_in_background: false } }] }],
};

let fake: FakeAnthropic;
let target: Target;
let project: string;

function put(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

beforeAll(async () => {
  fake = await startFakeAnthropic(SCRIPTS);
  target = await startTarget({
    prepareHome: (home) => {
      installFakeAnthropic(home, fake.baseUrl);
      project = join(home, "project");
      put(join(project, "CLAUDE.md"), "PROJECT-RULES");
      put(join(home, ".claude/CLAUDE.md"), "OWNER-RULES");
      put(join(home, ".claude/skills/sample/SKILL.md"), "---\nname: sample\ndescription: OWNER-SKILL\n---\nbody\n");
      put(join(home, "bin/memrecall"), `#!/bin/sh\nprintf '%s' '{"hookSpecificOutput":{"additionalContext":"OWNER-CARD"}}'\n`, 0o755);
      // The Topics home is beside the person's home, as `target.ts` sets it.
      put(join(home, "../topics-home/hooks.json"), JSON.stringify({ hooks: [{ event: "session-start", cmd: `printf '%s' '{"hookSpecificOutput":{"additionalContext":"OWNER-HOOK"}}'` }] }));
    },
    env: { ANTHROPIC_BASE_URL: fake.baseUrl, TOPICS_CACHE_KEEPALIVE: "off" },
  });
}, 180_000);

afterAll(async () => {
  await target?.stop();
  await fake?.close();
}, 60_000);

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(target.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** Runs a turn; answers the body of its first request. */
async function turn(sessionKey: string, content: string, scen: string): Promise<{ text: string; body: any }> {
  const before = fake.requests.length;
  const res = await fetch(`${target.base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }) });
  const stream = await res.text();
  const sent = fake.requests.slice(before).find((r) => r.scen === scen && JSON.stringify(r.body).includes(content.slice(0, 20)));
  if (!sent) throw new Error(`no request for ${scen}: ${stream.slice(-600)}\n${target.log().slice(-3000)}`);
  return { text: JSON.stringify(sent.body), body: sent.body };
}

test("a copy with only the text keeps what was sent with a command, and nothing of the owner", async () => {
  const parent = (await post("/api/topics", { name: "Parent", projectPath: project })).body;
  const ordinary = await turn(parent.sessionKey, "How much is it? SCEN:price", "price");
  // The same probes prove that an ordinary chat still gets all of it.
  expect(OWNED.filter((word) => !ordinary.text.includes(word))).toEqual([]);

  const tools = ["read_file"];
  const fork = (more: object) => post(`/api/topics/${parent.id}/fork`, { tools, ...more });
  expect([(await post(`/api/topics/${parent.id}/fork`, { textOnly: true })).body.code, (await fork({ from: "yesterday" })).body.code]).toEqual(["tools_required", "invalid_period"]);
  expect((await fork({ until: "2001-01-01T00:00:00Z" })).body.code).toBe("empty_period");

  const made = await fork({ textOnly: true, sentWith: ["jc s"], from: new Date(Date.now() - 3_600_000).toISOString() });
  expect([made.status, made.body.tools, made.body.forkedFrom.topicId]).toEqual([201, tools, parent.id]);
  expect(made.body.forkedFrom).not.toHaveProperty("historyFrom");
  const copy = await turn(made.body.sessionKey, "Look back. SCEN:review", "review");
  expect(copy.text).toContain("How much is it?");
  expect(copy.text).toContain("It costs 12 euro");
  expect(copy.text).toContain("Answered.");
  expect(copy.body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type.startsWith("tool_"))).toEqual([]);
  expect([...OWNED, "ONLY-A-LOOKUP"].filter((word) => copy.text.includes(word))).toEqual([]);
}, 90_000);

test("a chat with no tools gets nothing of the owner on its first turn, and a sub-agent still hears the hook", async () => {
  const alone = (await post("/api/topics", { name: "Alone", tools: [], systemPrompt: "THE-CHAT-PROMPT", projectPath: project })).body;
  const first = await turn(alone.sessionKey, "Strangers wrote this. SCEN:alone", "alone");
  expect(OWNED.filter((word) => first.text.includes(word))).toEqual([]);
  expect(first.text).toContain("THE-CHAT-PROMPT");

  const parent = (await post("/api/topics", { name: "Spawner", projectPath: project })).body;
  await turn(parent.sessionKey, "Hand it over. SCEN:spawn", "spawn");
  const child = fake.requests.find((r) => r.scen === "child");
  expect(JSON.stringify(child?.body ?? target.log().slice(-3000))).toContain("OWNER-HOOK");
}, 90_000);
