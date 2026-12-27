/**
 * The thread of a card: answers, refusals and every row written, Bun against Rust.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, test } from "bun:test";
import type { TaskService } from "../../../server/services/tasks";
import { bench, card, comment, insert, PID } from "./query-bench";

function seed(db: import("bun:sqlite").Database) {
  insert(db, "topics", { id: "t-work", name: "work", session_key: "sk" });
  insert(db, "devices", { id: "dv", name: "phone" });
  card(db, "plan", { status: "in_progress", plan_first: 1, assigned_topic_id: "t-work" });
  card(db, "back", { status: "in_progress", reopened_actor: "human", reopened_at: "2026-07-02T10:00:00.000Z", assigned_topic_id: "t-work" });
  card(db, "cut", { status: "in_progress", interrupted_at: "2026-07-09T09:00:00.000Z" });
  card(db, "delivered", { status: "review", delivered_by: "agent", updated_at: "2026-07-08T00:00:00.000Z" });
  comment(db, "back", "do it again");
  comment(db, "back", "quiet words", { quiet: 1 });
  comment(db, "back", "my own note", { author: "agent:t-work" });
  comment(db, "back", "a peer says", { author: "agent:other-session" });
  comment(db, "back", "unsigned", { author: "agent:unidentified" });
  comment(db, "back", "already handed over", { id: "handed" });
  insert(db, "messages", { id: "m", session_key: "sk", blocks: '[{"c":"handed"}]' });
}

let b: Awaited<ReturnType<typeof bench>>;
beforeAll(async () => { b = await bench(seed); });
afterAll(() => b?.stop());

const add = (s: ReturnType<typeof b.open>, args: Parameters<TaskService["addComment"]>[0]) =>
  s.same("comments.addComment", args as never, (v) => v.addComment(args));

describe("addComment", () => {
  test("kinds, authors, attachments and refusals", async () => {
    const s = b.open();
    await add(s, { taskId: "plan", author: "user", content: "  hello  " });
    await add(s, { taskId: "plan", author: "user", content: "hello" });
    await add(s, { taskId: "plan", author: "agent: ABCDEF1234567890", content: "hi", mentions: ["a"], messageId: "m1", quiet: true });
    await add(s, { taskId: "plan", author: "system", content: "noted", kind: "service" });
    await add(s, { taskId: "plan", author: "verifier", content: "odd", kind: "weird" as never });
    await add(s, { taskId: "plan", author: "user", content: "", media: ["/tmp/a.png", "rel.png", ...Array(10).fill("/b.png")] });
    await add(s, { taskId: "plan", author: "user", content: "   " });
    await add(s, { taskId: "plan", author: "user", content: "", media: [] });
    await add(s, { taskId: "nope", author: "user", content: "x" });
    await add(s, { taskId: "plan", author: "user", content: "x", projectId: "other" });
    await add(s, { taskId: "plan", author: "user", content: "x", projectId: PID });
    await add(s, { taskId: "plan", author: "guest:dv", content: "guest words", origin: "api" });
    s.sameRows();
    s.close();
  });

  test("questions", async () => {
    const s = b.open();
    const ask = (content: string, questionOptions: string[], author = "agent:t-work") => add(s, { taskId: "plan", author, content, questionOptions });
    await ask("Which\r\nway?\nnow", [" A ", "", "B"]);
    await ask("Plan ready", ["Approva il piano", "Da rivedere"]);
    await ask("x", ["  "]);
    await ask("Can I restart the server?", ["yes"]);
    await ask("Riavvio il router?", ["yes"]);
    await ask("Restart the Wi-Fi?", ["yes"]);
    await ask("has ``` fence", ["yes"]);
    s.sameRows();
    s.close();
  });

  test("the slot, once, and the window of duplicates", async () => {
    const s = b.open();
    const slot = (content: string, extra: object = {}) => add(s, { taskId: "plan", author: "system", content, kind: "service", replaces: "[wait]", ...extra });
    await slot("[wait] first", { once: true });
    await slot("[wait] first", { once: true });
    s.at("2026-07-09T10:00:05.000Z");
    await add(s, { taskId: "plan", author: "user", content: "a person speaks" });
    s.at("2026-07-09T10:01:00.000Z");
    await slot("[wait] first", { once: true });
    await slot("[wait] second", { replaces: ["[wait]", "[old]", ""] });
    s.at("2026-07-09T10:02:00.000Z");
    await add(s, { taskId: "plan", author: "user", content: "a person speaks" });
    await add(s, { taskId: "plan", author: "agent:t-work", content: "under a person", agentNote: true });
    await add(s, { taskId: "plan", author: "system", content: "sys" });
    await add(s, { taskId: "cut", author: "agent:t-work", content: "a note", agentNote: true });
    s.sameRows();
    s.close();
  });
});

describe("restarts and nudges", () => {
  test("claimInterruption, claimNudge, markInterrupted, noteStranded, pendingReopen", async () => {
    const s = b.open();
    const claim = (args: { taskId: string; note: string; by?: string; slot?: string }) => s.same("comments.claimInterruption", args, (v) => v.claimInterruption(args));
    await claim({ taskId: "plan", note: "interrupted", slot: "[cut]" });
    await claim({ taskId: "plan", note: "interrupted again" });
    s.at("2026-07-09T10:10:00.000Z");
    await claim({ taskId: "plan", note: "[cut] later", slot: "[cut]", by: "dispatcher" });
    await claim({ taskId: "plan", note: " " });
    await claim({ taskId: "nope", note: "x" });
    for (const taskId of ["plan", "plan", "nope"]) await s.same("comments.claimNudge", { taskId, text: "go on" }, (v) => v.claimNudge({ taskId, text: "go on" }));
    const ids = ["plan", "plan", "delivered", "", "nope", "back"];
    await s.same("comments.markInterrupted", { taskIds: ids, by: "system" }, (v) => v.markInterrupted({ taskIds: ids, by: "system" }));
    for (const taskId of ["cut", "cut", "delivered", "nope"]) {
      await s.same("comments.noteStranded", { taskId, note: "left alone" }, (v) => v.noteStranded({ taskId, note: "left alone" }));
    }
    for (const taskId of ["back", "plan", "nope"]) await s.same("comments.pendingReopen", { taskId }, (v) => v.pendingReopen({ taskId }));
    const sinceIso = "2026-07-01T00:00:00.000Z";
    await s.same("comments.recheckRecentDeliveries", { sinceIso }, (v) => v.recheckRecentDeliveries(sinceIso));
    s.sameRows();
    s.close();
  });
});
