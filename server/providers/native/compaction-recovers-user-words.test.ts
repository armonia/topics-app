/** @covers RT-03 @covers CHAT-COMPACT-08 */
import { describe, expect, test } from "bun:test";
import { compact } from "./compaction";
import type { AgentMessage } from "./agent-loop";
import { historyFromPersistedThread, type PersistedTurn } from "./history-rehydrate";

/** A long work session in which the person said something in the middle of it. */
function sessionWithUserWords(rounds: number): AgentMessage[] {
  const msgs: AgentMessage[] = [{ role: "user", content: "Start the task." }];
  for (let i = 0; i < rounds; i++) {
    msgs.push({ role: "assistant", content: [{ type: "text", text: `round ${i}` }, { type: "tool_use", id: `t${i}`, name: "read_file", input: {} }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x".repeat(500) }] });
    if (i === 100) msgs.push({ role: "user", content: "by mod I mean the game modification, not AI models" });
    if (i === 100) msgs.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  }
  return msgs;
}

describe("compaction keeps what the person said", () => {
  test("a message of the person inside the removed stretch is quoted back, with the order to re-read it", () => {
    const c = compact(sessionWithUserWords(2_000), { windowTokens: 10_000, overheadChars: 0 });
    const head = String(c.messages[0]!.content);
    expect(head).toContain("were removed to fit the context window");
    expect(head).toContain("by mod I mean the game modification");
    expect(head).toContain("Re-read them before you ask for any clarification");
  });
});

const at = (i: number) => new Date(Date.UTC(2026, 11, 25, 0, i)).toISOString();

/** The automatic rows of a real chat, each with the sender the server records. */
const AUTOMATIC: unknown[][] = [
  [{ kind: "subagent-result", results: [], wake: true }],
  [{ kind: "process-exit", processId: "p", exitCode: 0, label: "render", wake: true }],
  [{ kind: "agent-message", route: {} }],
  [{ kind: "scheduled-job", jobId: "j", runId: "r" }],
  [{ kind: "hook-nudge", attempt: 1 }],
  [{ kind: "steered", byAgent: true }],
];

describe("compaction keeps every word the person wrote, and only theirs", () => {
  test("thirty of the person's messages among two hundred automatic ones: all there, in order, dated", () => {
    const thread: PersistedTurn[] = [];
    const push = (role: string, content: string, blocks?: unknown) => thread.push({ role, content, blocks, timestamp: at(thread.length) });
    const reply = () => push("assistant", `work ${"x".repeat(2_000)}`);
    push("user", "Make the reel.");
    reply();
    const dates: string[] = [];
    let automatic = 0;
    for (let i = 0; i < 30; i++) {
      dates.push(at(thread.length));
      push("user", `wow <person-${i}>`);
      reply();
      for (let k = 0; k < (i < 20 ? 7 : 6); k++, automatic++) {
        push("user", `notice <machine-${automatic}>`, AUTOMATIC[automatic % AUTOMATIC.length]);
        reply();
      }
    }
    expect(automatic).toBe(200);
    push("user", "and now?");

    const sent = historyFromPersistedThread(thread, 1, 20_000);
    const head = String(sent[0]!.content);
    const all = sent.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
    const found = dates.map((_, i) => all.indexOf(`<person-${i}>`));
    expect(found.every((p, i) => p >= 0 && (i === 0 || p > found[i - 1]!))).toBe(true);
    expect(head).not.toContain("<machine-");
    expect(head).toContain(`[${dates[0]!.slice(0, 16).replace("T", " ")}] wow <person-0>`);
  });

  test("a yes keeps the files it was said about, and a channel's person counts", () => {
    const thread: PersistedTurn[] = [];
    const push = (role: string, content: string, blocks?: unknown) => thread.push({ role, content, blocks, timestamp: at(thread.length) });
    push("user", "Make the reel.");
    push("assistant", "Draft: `/tmp/Reel Rocco/v3.mp4`, cover ![](/tmp/cover.png). Source: notes.ts");
    push("user", "notice", [{ kind: "subagent-result", results: [], wake: true }]);
    push("assistant", "The sub-agent is done.");
    push("user", "wow <yes>");
    push("assistant", `work ${"x".repeat(2_000)}`);
    push("user", "relayed <channel>", [
      { kind: "dispatched-envelope", byPerson: true, route: {} },
      { kind: "steered", route: {} },
    ]);
    for (let i = 0; i < 40; i++) {
      push("assistant", `work ${"x".repeat(2_000)}`);
      push("user", "go", [{ kind: "goal-nudge", attempt: 1 }]);
    }
    push("user", "and now?");

    const head = String(historyFromPersistedThread(thread, 1, 10_000)[0]!.content);
    expect(head).toContain("wow <yes> [files in the reply before: /tmp/Reel Rocco/v3.mp4, /tmp/cover.png]");
    expect(head).toContain("relayed <channel>");
    expect(head).not.toContain("notes.ts");
  });

  test("past the budget the oldest are shortened and none is skipped", () => {
    const personWords = Array.from({ length: 100 }, (_, i) => ({ text: `<${i}> ${"y".repeat(1_000)}` }));
    const head = String(compact(sessionWithUserWords(2_000), { windowTokens: 10_000, personWords }).messages[0]!.content);
    for (let i = 0; i < 100; i++) expect(head).toContain(`<${i}> `);
    expect(head).toContain(`<99> ${"y".repeat(1_000)}`);
    expect(head).not.toContain(`<0> ${"y".repeat(100)}`);
    expect(head.length).toBeLessThan(30_000);
  });
});
