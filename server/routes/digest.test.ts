/**
 * The decision digest through its route, on the REAL board router: a reply
 * reaches the card through the comment route the quick-reply button posts to.
 * @covers HOLD-43, HOLD-41
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDigestRouter } from "./digest";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { boardCommentPoster, cardQuestionOf, createDigestService } from "../digest/service";
import { parseDeliverySettings } from "../../server/schedule/deliver/settings";
import type { SendRequest } from "../schedule/deliver/send";
import { _resetRoutedAsks, pendingRoutedAsk, routeAskToTaskThread } from "../services/board-ask-routing";
import { cancelAsk } from "../lib/ask-user-bridge";
import { topicSessionKey } from "../services/agent-census";
import { createTaskService } from "../services/tasks";
import type { NeedsYouRow } from "../../shared/needs-you";

let dir: string | null = null;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; _resetRoutedAsks(); });

const settingsJson = JSON.stringify({ adapter: { argv: ["/bin/true"] }, owner: { channel: "", chat: "", thread: "" }, digest: { hours: [9], tz: "UTC" } });

async function setup() {
  const db = freshDb();
  const broadcasts: unknown[] = [];
  db.run("INSERT INTO topics (id) VALUES ('top-dg')");
  const tasksRouter = createTasksRouter(makeCtx(db, broadcasts), { onEnterTodo() {}, onLeaveTodo() {}, resume: async () => {} } as never);
  const card = await (await call(tasksRouter, "POST", "/api/boards/pX/tasks", { text: "Release the build", status: "in_progress" }))!.json();
  db.prepare("UPDATE tasks SET assigned_topic_id = 'top-dg' WHERE id = ?").run(card.id);
  _resetRoutedAsks();
  const session = topicSessionKey("top-dg");
  // The question the agent asks, written as the board writes one: a question block with its options.
  const asked = routeAskToTaskThread({
    db,
    comment: (a: { taskId: string; content: string; options: string[] }) => {
      const id = `q-${Math.random().toString(16).slice(2, 8)}`;
      const block = `\`\`\`question\n${a.content}\n${a.options.map((o) => `- ${o}`).join("\n")}\n\`\`\``;
      db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'agent:top-dg', ?, 'comment', ?)").run(id, a.taskId, block, new Date().toISOString());
      return id;
    },
    deliver: () => true,
  } as never, { sessionKey: session, questions: [{ key: "release", question: "Release now?", options: ["Release (recommended)", "Hold"] }] })!;

  dir = mkdtempSync(join(tmpdir(), "digest-route-"));
  const sent: SendRequest[] = [];
  const rows = (): NeedsYouRow[] => [
    { key: `task:${card.id}`, source: "card", title: "Release the build", reason: "question", class: null, due: null, since: 1, link: null, taskId: card.id },
    { key: "topic:t9", source: "chat", title: "A chat asks", reason: "chat", class: null, due: null, since: 2, link: null, taskId: null },
  ];
  const clock = { at: "2026-12-09T09:10:00Z" };
  const digest = createDigestService({
    settings: () => parseDeliverySettings(settingsJson, {}),
    rows,
    cardOf: (taskId) => {
      const got = createTaskService(db).get(taskId);
      return got?.task ? { projectId: got.task.projectId, group: "Alpha", question: cardQuestionOf(got.comments) } : null;
    },
    jobs: () => [{ id: "j1", name: "Nightly sync", enabled: true, lastRun: { status: "error" } }],
    stateFile: join(dir, "decision-digest.json"),
    send: async (request) => { sent.push(request); return "delivered"; },
    postCardComment: boardCommentPoster(tasksRouter),
    now: () => new Date(clock.at),
  });
  const router = createDigestRouter({ json: (d: unknown, status = 200) => Response.json(d, { status }), readJSON: (req: Request) => req.json() } as never, { digest });
  const hit = async (method: string, path: string, body?: unknown) => {
    const req = new Request(`http://x${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) });
    const res = await router(req, new URL(req.url), path, method);
    return { status: res!.status, body: (await res!.json()) as any };
  };
  return { card, asked, session, sent, hit, digest, db, clock };
}

describe("digest routes", () => {
  test("preview renders without sending; send keeps the numbers; reply 'ok' answers the open question like the button", async () => {
    const { card, asked, session, sent, hit, db } = await setup();
    const preview = await hit("GET", "/api/digest/preview");
    expect(preview.body.text).toStartWith("Punto (nuovo, da Topics) 09/12 09:10\nDecisioni per te: rispondi col numero (1). In coda: 1.");
    expect(preview.body.text).toMatch(/^1\.1 Release the build: .*Release now\?$/m);
    expect(preview.body.text).toContain("(consigliata: Release)");
    expect(preview.body.text).toContain("Automazioni in errore: 1");
    expect(sent).toHaveLength(0);

    const send = await hit("POST", "/api/digest/send");
    expect(send.body.state).toBe("delivered");
    expect(sent[0]!.text).toBe(preview.body.text);

    expect(pendingRoutedAsk(card.id)?.askId).toBe(asked.askId);
    const reply = await hit("POST", "/api/digest/reply", { text: "ok" });
    expect(reply.body).toMatchObject({ ok: true, errors: [], applied: [{ n: "1.1", action: "answered", content: "Release (recommended)", delivery: "answered" }] });
    // The rendez-vous the button closes is closed.
    expect(pendingRoutedAsk(card.id)).toBeNull();
    // A person's answer, not automation: the CI phase and the bounce count read `interface` as a person (LAND-16).
    const answer = db.prepare("SELECT origin FROM task_comments WHERE task_id = ? AND author = 'user' AND content LIKE 'Release%' ORDER BY created_at DESC LIMIT 1").get(card.id) as { origin: string | null } | null;
    expect(answer?.origin).toBe("interface");

    // The same reply again names an item that changed: nothing is posted twice.
    const again = await hit("POST", "/api/digest/reply", { text: "ok" });
    expect(again.body.ok).toBe(false);
    expect(again.body.errors[0]).toContain("1.1 changed since the digest");
    expect(again.body.understood).toBe(false); // @covers HOLD-45: the second «ok» goes on to whoever listens
    cancelAsk(session, "end of test");
  });

  // @covers HOLD-45
  test("an ok four hours after the digest is not a reply and the question stays open", async () => {
    const { session, hit, clock, db, card } = await setup();
    await hit("POST", "/api/digest/send");
    clock.at = "2026-12-09T13:30:00Z";
    const late = await hit("POST", "/api/digest/reply", { text: "ok" });
    expect(late.body.understood).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND author = 'user'").get(card.id)).toEqual({ n: 0 });
    cancelAsk(session, "end of test");
  });

  test("a chat row is not answerable, an unknown number is named, an empty body is a 400", async () => {
    const { session, hit } = await setup();
    await hit("POST", "/api/digest/send");
    expect((await hit("POST", "/api/digest/reply", { text: "2.1 yes" })).body.errors).toEqual([expect.stringContaining("no recommended answer")]);
    expect((await hit("POST", "/api/digest/reply", { text: "2.1 later" })).body.errors).toEqual(["2.1 (A chat asks) is not answerable from the digest: open it in the app."]);
    expect((await hit("POST", "/api/digest/reply", { text: "7.7 ok" })).body.errors).toEqual(["There is no 7.7 in the last digest."]);
    expect((await hit("POST", "/api/digest/reply", {})).status).toBe(400);
    cancelAsk(session, "end of test");
  });

  test("the tick sends once for the slot, then waits for something new", async () => {
    const { session, sent, digest } = await setup();
    expect((await digest.tick())?.state).toBe("delivered");
    expect(sent[0]!.key).toBe("digest:2026-12-09@09");
    expect(await digest.tick()).toBeNull();
    expect(sent).toHaveLength(1);
    cancelAsk(session, "end of test");
  });
});
