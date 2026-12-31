/**
 * A wait declared over the route keeps the branch the card's worktree carries.
 *
 * The branch is asked of a real git, off the event loop, before the wait frees the topic.
 * What happens to the card while git answers decides whether the wait is still written.
 *
 * @covers LOOP-SPAWN-01
 * @covers KANBAN-07
 * @covers MAIL-04
 * @covers KANBAN-RECON-04
 * @covers RUSTSRV-16
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { MAIL_SQL, mailbox, message } from "../mail/inbox/inbox-test-support";
import { commitRound } from "../mail/inbox/store";
import { wakeCardFromWait } from "../mail/waits/card-wake";
import { createMailWaits } from "../mail/waits/service";
import { isHeld } from "../services/step-owners";
import { createTaskService } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const T0 = "2026-11-28T10:00:00.000Z";
const BOX = mailbox();
const root = mkdtempSync(join(tmpdir(), "defer-branch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeAll(() => {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { stdio: "ignore", env: gitEnv() });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "topics/own-work");
  git("commit", "-q", "--allow-empty", "-m", "work");
});

/** A card at work on `top-wait`. `whileGitAnswers` runs once, after git was started and before it can answer. */
async function setup() {
  const db = freshDb();
  db.exec(MAIL_SQL);
  const hook: { whileGitAnswers?: () => void } = {};
  const waits = createMailWaits({
    db, mailboxes: () => [BOX], now: () => new Date(T0),
    owners: {
      isOpen: () => true,
      wakeCard: (wait) => { wakeCardFromWait(db, createTaskService(db), wait, new Date(T0)); return "done"; },
      wakeChat: async () => "done",
    },
  });
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    mailWaits: () => waits,
    repoRootFor: () => {
      const run = hook.whileGitAnswers;
      hook.whileGitAnswers = undefined;
      if (run) setTimeout(run, 0);
      return root;
    },
  });
  db.run("INSERT INTO topics (id) VALUES ('top-wait')");
  const card = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
  db.prepare("UPDATE tasks SET assigned_topic_id = 'top-wait', status = 'in_progress', dispatch_state = 'working' WHERE id = ?").run(card.id);
  return {
    db, waits, hook,
    row: () => db.prepare("SELECT status, dispatch_state, wait_reason, prior_branch, assigned_topic_id FROM tasks WHERE id = ?").get(card.id) as Record<string, string | null>,
    held: () => isHeld(db, card.id),
    // "I'll take it", through the person's own route.
    take: async () => (await call(router, "POST", `/api/boards/${card.projectId}/tasks/${card.id}/take`, {}, { "X-Topics-Action-Origin": "interface" }))!.status,
    stop: () => { db.prepare("UPDATE tasks SET status = 'backlog', dispatch_state = 'stopped', assigned_topic_id = NULL WHERE id = ?").run(card.id); },
    defer: async () => (await call(router, "POST", `/api/sessions/s1/tasks/${card.id}/defer`, { reason: "the CI is running", minutes: 15 }))!,
    waitForMail: async (from = "sender@example.test") => (await call(router, "POST", "/api/sessions/s1/mail-waits", {
      task_id: card.id, mailbox: BOX.name, from, expires_at: "2026-11-30T10:00:00.000Z",
    }))!,
  };
}

test("a wait declared over the route keeps the branch the card's worktree carries", async () => {
  const s = await setup();
  expect((await s.defer()).status).toBe(200);
  expect(s.row()).toMatchObject({ status: "todo", prior_branch: "topics/own-work", assigned_topic_id: null });
});

test("a card stopped while git answers stays stopped: the wait is refused", async () => {
  const s = await setup();
  s.hook.whileGitAnswers = s.stop;
  const answer = await s.defer();
  expect(s.row()).toMatchObject({ status: "backlog", dispatch_state: "stopped" });
  expect(answer.status).toBe(409);
  expect((await answer.json()).code).toBe("card_changed");
});

test("a wait for a mail parks the card with its branch", async () => {
  const s = await setup();
  const answer = await (await s.waitForMail()).json();
  expect(answer).toMatchObject({ status: "open", parked: true });
  expect(s.row()).toMatchObject({ status: "todo", wait_reason: `mail-wait:${answer.waitId}`, prior_branch: "topics/own-work" });
});

test("a mail that lands while git answers never leaves the card parked on a finished wait", async () => {
  const s = await setup();
  let swept: Promise<unknown> | undefined;
  s.hook.whileGitAnswers = () => {
    commitRound(s.db, { mailbox: BOX.name, messages: [message("m1", T0)], cursor: null, now: new Date(T0), isOwn: () => false, onStored: (rows) => s.waits.onStored(BOX, rows) });
    swept = s.waits.sweep();
  };
  const answer = await (await s.waitForMail()).json();
  expect(swept).toBeDefined();
  await swept;
  await s.waits.sweep();
  expect(s.row()).toMatchObject({ status: "in_progress", wait_reason: null });
  expect(answer.status).toBe("matched");
});

test("a card stopped while git answers gets no wait for a mail", async () => {
  const s = await setup();
  s.hook.whileGitAnswers = s.stop;
  const answer = await s.waitForMail();
  expect(s.row()).toMatchObject({ status: "backlog", dispatch_state: "stopped" });
  expect(answer.status).toBe(409);
  expect(s.db.query("SELECT COUNT(*) AS n FROM mail_waits").get()).toEqual({ n: 0 });
});

test("a card archived while git answers is not put to wait", async () => {
  const s = await setup();
  s.hook.whileGitAnswers = () => { s.db.run("UPDATE tasks SET archived = 1"); };
  const answer = await s.defer();
  expect(answer.status).toBe(409);
  expect((await answer.json()).code).toBe("card_changed");
  expect(s.row()).toMatchObject({ status: "in_progress", wait_reason: null, assigned_topic_id: "top-wait" });
});

test("a second mail wait on a card is refused and names the one it already has", async () => {
  const s = await setup();
  const first = await (await s.waitForMail()).json();
  const second = await s.waitForMail("other@example.test");
  expect(second.status).toBe(409);
  const refusal = await second.json();
  expect(refusal.code).toBe("already_waiting");
  expect(refusal.error).toContain("sender@example.test");
  expect(refusal.error).toContain(first.waitId);
  expect(s.row()).toMatchObject({ wait_reason: `mail-wait:${first.waitId}` });
  expect(s.db.query("SELECT from_match, status FROM mail_waits").all()).toEqual([{ from_match: "sender@example.test", status: "open" }]);
});

test("a timed wait on a card waiting for a mail is refused, and the mail wakes it once", async () => {
  const s = await setup();
  const first = await (await s.waitForMail()).json();
  const timed = await s.defer();
  expect(timed.status).toBe(409);
  const refusal = await timed.json();
  expect(refusal.code).toBe("already_waiting");
  expect(refusal.error).toContain(first.waitId);
  expect(s.row()).toMatchObject({ wait_reason: `mail-wait:${first.waitId}` });
  commitRound(s.db, { mailbox: BOX.name, messages: [message("m1", T0)], cursor: null, now: new Date(T0), isOwn: () => false, onStored: (rows) => s.waits.onStored(BOX, rows) });
  await s.waits.sweep();
  await s.waits.sweep();
  expect(s.row()).toMatchObject({ dispatch_state: "queued", wait_reason: null });
  expect(s.db.query("SELECT COUNT(*) AS n FROM task_comments WHERE author = 'system' AND kind = 'service'").get()).toEqual({ n: 1 });
});

for (const [name, ask] of [["a declared wait", "defer"],["a wait for a mail", "waitForMail"]] as const) {
  test(`a card a person takes while git answers stays theirs, with its conversation: ${name}`, async () => {
    const s = await setup();
    let taken: Promise<number> | undefined;
    s.hook.whileGitAnswers = () => { taken = s.take(); };
    const answer = await s[ask]();
    expect(await taken).toBe(200);
    expect(s.held()).toBe(true);
    expect(s.row()).toMatchObject({ status: "in_progress", assigned_topic_id: "top-wait", wait_reason: null });
    expect(answer.status).toBe(409);
    expect((await answer.json()).code).toBe("card_changed");
    expect(s.db.query("SELECT COUNT(*) AS n FROM mail_waits").get()).toEqual({ n: 0 });
  });
}

test("a card a person already holds is not put to wait", async () => {
  const s = await setup();
  expect(await s.take()).toBe(200);
  const answer = await s.defer();
  expect(answer.status).toBe(409);
  expect((await answer.json()).code).toBe("card_changed");
  expect(s.row()).toMatchObject({ status: "in_progress", wait_reason: null });
});
