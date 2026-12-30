/**
 * The whole round of a card that waits for a mail: parked by its own turn, woken by the mail, one turn.
 *
 * The agent asks for a second mail in the same turn. Before the refusal the second wait took the
 * card over, the first mail woke nothing and the card slept until the second one or the deadline.
 *
 * @covers MAIL-04
 */
import { expect, test } from "bun:test";
import { MAIL_SQL, mailbox, message } from "../mail/inbox/inbox-test-support";
import { commitRound } from "../mail/inbox/store";
import { wakeCardFromWait } from "../mail/waits/card-wake";
import { createMailWaits } from "../mail/waits/service";
import type { TurnEndInfo } from "../providers/stop-reason";
import { createTaskAttemptStore } from "../services/task-attempts";
import { createTaskDispatcher, type TaskDispatcher } from "../services/task-dispatcher";
import { createTaskService } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const T0 = "2026-11-28T10:00:00.000Z";
const BOX = mailbox();

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

test("park, mail, one single wake through the dispatcher", async () => {
  const db = freshDb();
  db.exec(MAIL_SQL);
  const svc = createTaskService(db);
  const turns: string[] = [];
  let endTurn: ((info: TurnEndInfo) => void) | undefined;
  let dispatcher: TaskDispatcher | undefined;
  const waits = createMailWaits({
    db, mailboxes: () => [BOX], now: () => new Date(T0),
    owners: {
      isOpen: () => true,
      wakeCard: (wait) => {
        const { requeued } = wakeCardFromWait(db, svc, wait, new Date(T0));
        if (requeued) dispatcher!.onEnterTodo(requeued.projectId!, requeued.taskId);
        return "done";
      },
      wakeChat: async () => "done",
    },
  });
  dispatcher = createTaskDispatcher({
    svc,
    attempts: createTaskAttemptStore(db),
    resolveProject: () => ({ path: "/proj/one", projectStoreId: "store-1" }),
    createTopic: () => {
      db.run("INSERT OR IGNORE INTO topics (id) VALUES ('top-s1')");
      return { topicId: "top-s1", sessionKey: "s1" };
    },
    createWorktree: async () => "wt-1",
    topicExists: () => true,
    runTurn: (_sessionKey, content) => new Promise<TurnEndInfo | void>((res) => { turns.push(content); endTurn = res; }),
    broadcast: () => {},
    graceMs: 0,
    retryBackoffMs: 0,
    log: () => {},
  });
  const router = createTasksRouter(makeCtx(db, []), dispatcher, { mailWaits: () => waits });
  const card = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
  db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(card.id);
  svc.updateBoardSettings(card.projectId, { autoDispatch: true });
  const round = async () => { await dispatcher!.tick(card.projectId); await flush(); };
  const ask = async (from: string) => (await call(router, "POST", "/api/sessions/s1/mail-waits", {
    task_id: card.id, mailbox: BOX.name, from, expires_at: "2026-11-30T10:00:00.000Z",
  }))!;

  await round();
  expect(turns.length).toBe(1);
  expect(await (await ask("sender@example.test")).json()).toMatchObject({ parked: true });
  expect(await (await ask("other@example.test")).json()).toMatchObject({ code: "already_waiting" });
  endTurn!({ end: "end_turn" });
  await flush();
  await round();
  expect(turns.length).toBe(1);

  commitRound(db, { mailbox: BOX.name, messages: [message("m1", T0)], cursor: null, now: new Date(T0), isOwn: () => false, onStored: (rows) => waits.onStored(BOX, rows) });
  await waits.sweep();
  await round();
  await waits.sweep();
  await round();
  expect(turns.length).toBe(2);
});
