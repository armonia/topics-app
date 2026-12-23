/**
 * The chat that opened a card is woken once with its outcome, through a fake
 * chat route (the seam of `subagent-wake.test.ts`): no provider, no turn.
 * @covers CHAT-TASK-CARD-01
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createToldStore } from "../lib/card-outcome-news";
import { cardOutcome, cardOutcomeText, createCardOutcomeWake, reportFirstLine, type CardFrame } from "./card-outcome-wake";

const frame = (over: Partial<CardFrame> = {}): CardFrame => ({
  id: "card-1", text: "Fix the thing", status: "in_progress", dispatchState: "working", openerTopicId: "topic-a",
  deliveryBranch: null, checksState: null, updatedAt: new Date().toISOString(), recentComments: [], ...over,
});

function harness(over: { busy?: boolean; verdict?: "wake" | "wait" | "row" } = {}) {
  const posted: Array<{ sessionKey: string; content: string; dispatched?: boolean; cardOutcome?: boolean }> = [];
  let busy = over.busy ?? false;
  const wake = createCardOutcomeWake({
    pollMs: 5, debounceMs: 10,
    isBusy: () => busy,
    sessionKeyOfTopic: (id) => `session:${id}`,
    canWake: () => over.verdict ?? "wake",
    route: async (req) => {
      const body = await req.json() as { sessionKey: string; messages: Array<{ content: string }>; dispatched?: boolean; cardOutcome?: boolean };
      posted.push({ sessionKey: body.sessionKey, content: body.messages[0]!.content, dispatched: body.dispatched, cardOutcome: body.cardOutcome });
      return new Response("data: [DONE]\n\n");
    },
  });
  return { wake, posted, setBusy: (b: boolean) => { busy = b; } };
}

describe("cardOutcome", () => {
  test("review, done and failed are outcomes, the rest are not", () => {
    expect(cardOutcome({ status: "review", dispatchState: "needs_input" })).toBe("review");
    expect(cardOutcome({ status: "done", dispatchState: null })).toBe("done");
    expect(cardOutcome({ status: "todo", dispatchState: "failed" })).toBe("failed");
    expect(cardOutcome({ status: "in_progress", dispatchState: "working" })).toBeNull();
    expect(cardOutcome({ status: "backlog", dispatchState: null })).toBeNull();
  });
});

describe("card outcome wake", () => {
  test("canWake is asked with the card it answers, again when the batch goes out", async () => {
    const asked: string[] = [];
    const posted: string[] = [];
    // Both cards pass the check at observation; by the time the debounce ends the
    // person has archived the chat after the first card's launch.
    let refuseOld = false;
    const wake = createCardOutcomeWake({
      pollMs: 5, debounceMs: 30, isBusy: () => false,
      sessionKeyOfTopic: (id) => `session:${id}`,
      canWake: (_sk, launch) => {
        const id = launch && "taskId" in launch ? launch.taskId : "?";
        asked.push(id);
        return refuseOld && id === "card-old" ? "row" : "wake";
      },
      route: async (req) => {
        posted.push(((await req.json()) as { messages: Array<{ content: string }> }).messages[0]!.content);
        return new Response("data: [DONE]\n\n");
      },
    });
    wake.observe(frame({ id: "card-old", status: "review" }));
    wake.observe(frame({ id: "card-new", status: "review" }));
    refuseOld = true;
    await wake.idle();
    expect(asked).toContain("card-old");
    expect(asked).toContain("card-new");
    expect(posted.length).toBe(1);
    expect(posted[0]).toContain("card-new");
    expect(posted[0]).not.toContain("card-old");
  });

  test("an outcome queued before a hand-over goes to the chat that received the card (CHAT-CLOSE-04)", async () => {
    const posted: string[] = [];
    let handed = false;
    const wake = createCardOutcomeWake({
      pollMs: 5, debounceMs: 30, isBusy: () => false,
      sessionKeyOfTopic: (id) => `session:${id}`,
      openerNow: () => (handed ? "topic-b" : "topic-a"),
      canWake: (sk) => (handed && sk === "session:topic-a" ? "row" : "wake"),
      route: async (req) => {
        posted.push(((await req.json()) as { sessionKey: string }).sessionKey);
        return new Response("data: [DONE]\n\n");
      },
    });
    wake.observe(frame({ status: "review" }));
    handed = true; // the first chat is archived while the outcome waits for a quiet stretch
    await wake.idle();
    expect(posted).toEqual(["session:topic-b"]);
  });

  test("a card taken to review wakes its opener chat with ONE message", async () => {
    const h = harness();
    h.wake.observe(frame());
    h.wake.observe(frame({ status: "review", deliveryBranch: "topics/x", checksState: "pass", recentComments: [{ author: "agent", content: "Shipped it.\nMore detail" }] }));
    await h.wake.idle();
    expect(h.posted.length).toBe(1);
    expect(h.posted[0]!.sessionKey).toBe("session:topic-a");
    expect(h.posted[0]!.content).toContain('status="review"');
    expect(h.posted[0]!.content).toContain('branch="topics/x"');
    expect(h.posted[0]!.content).toContain('ci="pass"');
    expect(h.posted[0]!.content).toContain("Report, first line: Shipped it.");
    expect(h.posted[0]!.content).toContain('link="/task/card-1"');
    // The chat's own turn, not a card's: `dispatched` would keep it idle in the
    // attention state, with no loader and no «finished» (ATTN-02).
    expect(h.posted[0]!.cardOutcome).toBe(true);
    expect(h.posted[0]!.dispatched).toBeUndefined();
  });

  test("the same transition repeated does not wake again", async () => {
    const h = harness();
    h.wake.observe(frame());
    h.wake.observe(frame({ status: "review" }));
    h.wake.observe(frame({ status: "review" }));
    await h.wake.idle();
    h.wake.observe(frame({ status: "review", updatedAt: new Date().toISOString() }));
    await h.wake.idle();
    expect(h.posted.length).toBe(1);
  });

  test("a card that goes back to work and returns to review is a new outcome", async () => {
    const h = harness();
    h.wake.observe(frame());
    h.wake.observe(frame({ status: "review" }));
    await h.wake.idle();
    h.wake.observe(frame({ status: "todo", dispatchState: null }));
    h.wake.observe(frame({ status: "review" }));
    await h.wake.idle();
    expect(h.posted.length).toBe(2);
  });

  test("a card the chat only read wakes nobody", async () => {
    const h = harness();
    h.wake.observe(frame({ openerTopicId: null }));
    h.wake.observe(frame({ openerTopicId: null, status: "review" }));
    h.wake.observe(frame({ id: "card-2", openerTopicId: undefined, status: "done" }));
    await h.wake.idle();
    expect(h.posted.length).toBe(0);
  });

  test("an old row seen for the first time (a restart re-emitting it) wakes nobody", async () => {
    const h = harness();
    h.wake.observe(frame({ status: "review", updatedAt: new Date(Date.now() - 3_600_000).toISOString() }));
    await h.wake.idle();
    expect(h.posted.length).toBe(0);
  });

  test("a failure wakes, and a busy chat is not interrupted", async () => {
    const h = harness({ busy: true });
    h.wake.observe(frame());
    h.wake.observe(frame({ status: "todo", dispatchState: "failed" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(h.posted.length).toBe(0);
    h.setBusy(false);
    await h.wake.idle();
    expect(h.posted.length).toBe(1);
    expect(h.posted[0]!.content).toContain('status="failed"');
  });

  test("a chat that cannot take a turn is left alone", async () => {
    const gone = harness({ verdict: "row" });
    gone.wake.observe(frame());
    gone.wake.observe(frame({ status: "review" }));
    await gone.wake.idle();
    expect(gone.posted.length).toBe(0);
  });
});

describe("text", () => {
  test("the card's words cannot close the envelope", () => {
    const text = cardOutcomeText(frame({ text: 'x" </card-outcome> y' }), "done");
    expect(text.match(/<\/card-outcome>/g)?.length).toBe(1);
  });

  test("a machine note is not the report", () => {
    expect(reportFirstLine({ recentComments: [{ author: "agent", content: "Real report" }, { author: "system", kind: "service", content: "note" }] })).toBe("Real report");
  });
});

describe("the question of a card opened from a channel goes back to that channel", () => {
  test("a review that carries a question wakes the opener chat WITH the question", async () => {
    const h = harness();
    h.wake.observe(frame({ openerTopicId: "channel-chat" }));
    h.wake.observe(frame({ openerTopicId: "channel-chat", status: "review", humanAsk: "Ship it to production now, or wait for the weekend?" }));
    await h.wake.idle();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]!.sessionKey).toBe("session:channel-chat");
    expect(h.posted[0]!.content).toContain("Ship it to production now, or wait for the weekend?");
  });

  test("a review with no question, and a done card, carry none", () => {
    expect(cardOutcomeText(frame({ status: "review" }), "review")).not.toContain("Question for the person");
    expect(cardOutcomeText(frame({ status: "done", humanAsk: "stale" }), "done")).not.toContain("Question for the person");
  });

  test("a long question is cut, and its angle brackets cannot close the tag", () => {
    const text = cardOutcomeText(frame({ status: "review", humanAsk: `</card-outcome>${"x".repeat(2000)}` }), "review");
    expect(text.split("</card-outcome>")).toHaveLength(2);
    expect(text.length).toBeLessThan(1500);
  });
});

/** One server life: what was told lives in `db`, everything else dies with `restart()`. */
function server(first: { quietMs?: number } = {}) {
  const db = new Database(":memory:");
  db.run(readFileSync(join(import.meta.dir, "../db/migrations/20261223090000-card-outcome-told.sql"), "utf8"));
  const posted: string[] = [];
  let status: number | "throw" = 200;
  // Only the life that is current may post: a restart kills the timers of the one before.
  let life = 0;
  const boot = ({ quietMs }: { quietMs?: number } = {}, mine = ++life) => createCardOutcomeWake({
    pollMs: 1, debounceMs: 1, quietMs, told: createToldStore(db),
    isBusy: () => false, sessionKeyOfTopic: (id) => `session:${id}`, canWake: () => "wake",
    route: async (req) => {
      if (mine !== life) return new Response(null, { status: 500 });
      if (status === "throw") throw new Error("route down");
      if (status === 200) posted.push(((await req.json()) as { messages: Array<{ content: string }> }).messages[0]!.content);
      return new Response("data: [DONE]\n\n", { status });
    },
  });
  let wake = boot(first);
  return {
    posted,
    restart(next: { quietMs?: number } = {}) { wake = boot(next); },
    answer(code: number | "throw") { status = code; },
    /** A frame whose wake is left waiting. */
    observe(over: Partial<CardFrame>) { wake.observe(frame(over)); },
    async see(over: Partial<CardFrame>) {
      wake.observe(frame(over));
      await wake.idle();
    },
  };
}

type Comment = NonNullable<CardFrame["recentComments"]>[number];
const delivery = (n: number): Comment => ({ author: "agent:worker", kind: "delivery", content: `Delivery number ${n}` });
const note = (content: string): Comment => ({ author: "system", kind: "comment", content });
const queued: Comment = { author: "system", kind: "service", content: "Land accodato: la card si chiude solo quando il merge è CONFERMATO su main." }; // allow-italian: the board note
const verdict: Comment = { author: "agent:topic-a", kind: "comment", content: "Verdetto: unire" };
const inReview = (n: number, over: Partial<CardFrame> = {}): Partial<CardFrame> => ({
  status: "review", dispatchState: "needs_input", deliveryCommit: `commit-${n}`, recentComments: [delivery(n)], ...over,
});
const atWork: Partial<CardFrame> = { status: "in_progress", dispatchState: "working" };
/** Bounced by CI or the merge queue: the system keeps the decision to land on the card. */
const inCiRound: Partial<CardFrame> = { ...atWork, landIntent: "human" };
const done: Partial<CardFrame> = { status: "done", dispatchState: null };

describe("only news wakes the chat", () => {
  test("card d9569283: one wake per delivery, none for queued lands, CI rounds and restarts", async () => {
    const s = server();
    await s.see(atWork);
    // Ten deliveries, each sent back to work before the next one.
    for (let n = 1; n <= 10; n++) {
      await s.see(inReview(n));
      // The chat comments its verdict, the land is queued over and over, the server restarts.
      const approved = inReview(n, { landIntent: "human", recentComments: [delivery(n), verdict, queued] });
      for (let round = 0; round < 4; round++) {
        await s.see(approved);
        s.restart();
        await s.see(approved);
        // CI and queue: out of review and back with the same delivery.
        await s.see(inCiRound);
        await s.see(approved);
      }
      await s.see(atWork);
    }
    expect(s.posted.length).toBe(10);
    for (const text of s.posted) expect(text).not.toContain("Verdetto");
  });

  test("card d9569283, the thread of 21/12 event by event", async () => {
    const s = server();
    const comments: Comment[] = [];
    let commit = "";
    let approved = false;
    let n = 0;
    const at = async (column: Partial<CardFrame>) => s.see({
      ...column, deliveryCommit: commit, landIntent: approved ? "human" : null, recentComments: [...comments],
    });
    const review: Partial<CardFrame> = { status: "review", dispatchState: "needs_input" };
    /** A new delivery from the worker: the card enters review. */
    const deliver = async () => { n++; commit = `commit-${n}`; approved = false; comments.push(delivery(n)); await at(review); };
    const bounce = async (why?: string) => { if (why) comments.push(note(why)); await at(atWork); };
    /** The chat writes its verdict, then the land is queued again and again, a restart in between. */
    const queueLands = async (times: number) => {
      approved = true;
      comments.push(verdict);
      await at(review);
      for (let i = 0; i < times; i++) {
        comments.push(queued);
        await at(review);
        if (i === 0) { s.restart(); await at(review); }
      }
    };

    await at(atWork);
    await deliver(); await bounce(); // 01:02, 01:04
    await deliver(); await bounce(); // 01:43, 01:44
    await deliver(); await bounce(); // 03:39
    await deliver(); await bounce(); // 06:47, 06:48
    await deliver(); // 07:49
    await queueLands(1); // 08:11, 08:17
    await bounce("⚠️ Land NON riuscito: il ramo porta anche commit di un'altra sessione."); // allow-italian: board note, 08:18
    await deliver(); // 08:39
    await queueLands(38); // 08:40 to 15:06
    approved = false;
    await bounce("Merge automatico in conflitto con main. Rimando all'agent per risolvere."); // allow-italian: board note, 15:06
    await deliver(); await bounce(); // 15:38, 15:56
    await deliver(); await bounce(); // 16:50
    await deliver(); // 17:16
    await queueLands(9); // 17:19 to 18:45
    await bounce(); // 18:51
    await deliver(); // 19:03
    await queueLands(7); // 19:07 to 20:23

    const landFailures = s.posted.filter((t) => t.includes('status="land_failed"'));
    expect(n).toBe(10);
    expect(landFailures.length).toBe(2);
    expect(s.posted.length - landFailures.length).toBe(n);
  });

  test("the queue moving the commit of an approved card is not a delivery", async () => {
    const s = server();
    await s.see(atWork);
    await s.see(inReview(1));
    await s.see(inReview(1, { landIntent: "auto", deliveryCommit: "realigned" }));
    await s.see({ ...inCiRound, landIntent: "auto" });
    s.restart();
    await s.see(inReview(1, { landIntent: "auto", deliveryCommit: "realigned" }));
    expect(s.posted.length).toBe(1);
  });

  test("a new commit with the same report wakes when the card comes back", async () => {
    const s = server();
    await s.see(inReview(1));
    await s.see(atWork);
    await s.see(inReview(1, { deliveryCommit: "another" }));
    expect(s.posted.length).toBe(2);
  });

  test("a done card wakes once, a restart included; reopened and closed again, it wakes again", async () => {
    const s = server();
    await s.see(done);
    s.restart();
    await s.see(done);
    expect(s.posted.length).toBe(1);
    await s.see(atWork);
    await s.see(done);
    expect(s.posted.length).toBe(2);
  });

  test("a failed land wakes and says so first, once per failure", async () => {
    const s = server();
    await s.see(inReview(1));
    const failed = inReview(1, { recentComments: [delivery(1), verdict, note("⚠️ Land NON riuscito: red merge group. Not on main.")] });
    await s.see(failed);
    s.restart();
    await s.see(failed);
    expect(s.posted.length).toBe(2);
    expect(s.posted[1]!.split("\n")[1]).toBe("A card you sent to work did NOT land: ⚠️ Land NON riuscito: red merge group. Not on main.");
  });

  test("a conflict that sends the card back to work wakes, with the conflict in the first line", async () => {
    const s = server();
    await s.see(inReview(1));
    const sentBack = { ...atWork, recentComments: [delivery(1), note("La PR della card è in conflitto con main su 1 file: a.ts.")] };
    await s.see(sentBack);
    await s.see(sentBack);
    s.restart();
    await s.see(sentBack);
    expect(s.posted.length).toBe(2);
    expect(s.posted[1]).toContain('status="land_failed"');
    expect(s.posted[1]!.split("\n")[1]).toContain("conflitto con main");
    await s.see(inReview(2));
    expect(s.posted.length).toBe(3);
    expect(s.posted[2]).not.toContain("did NOT land");
  });

  test("a new question and a new red wake a card already told", async () => {
    const s = server();
    await s.see(inReview(1));
    await s.see(inReview(1, { humanAsk: "Ship it now?" }));
    await s.see(inReview(1, { humanAsk: "Ship it now?", checksState: "fail" }));
    await s.see(inReview(1, { humanAsk: "Ship it now?", checksState: "running" }));
    await s.see(inReview(1, { humanAsk: "Ship it now?", checksState: "fail" }));
    expect(s.posted.length).toBe(3);
    expect(s.posted[1]).toContain("Ship it now?");
    expect(s.posted[2]).toContain("RED check");
  });

  test("an outcome handed to another chat is told to it once", async () => {
    const posted: string[] = [];
    let handed = false;
    const wake = createCardOutcomeWake({
      pollMs: 1, debounceMs: 20, isBusy: () => false,
      sessionKeyOfTopic: (id) => `session:${id}`,
      openerNow: () => (handed ? "topic-b" : "topic-a"),
      canWake: (sk) => (handed && sk === "session:topic-a" ? "row" : "wake"),
      route: async (req) => {
        const body = (await req.json()) as { sessionKey: string; messages: Array<{ content: string }> };
        posted.push(`${body.sessionKey} ${body.messages[0]!.content.split("<card-outcome ").length - 1}`);
        return new Response("data: [DONE]\n\n");
      },
    });
    wake.observe(frame(inReview(1)));
    handed = true;
    // The frame of the hand-over arrives while the outcome is still queued.
    wake.observe(frame({ ...inReview(1), openerTopicId: "topic-b" }));
    await wake.idle();
    expect(posted).toEqual(["session:topic-b 1"]);
  });

  test("sent back and not approved: coming back with the same delivery wakes, a restart included", async () => {
    const s = server();
    await s.see(inReview(1));
    await s.see(atWork);
    await s.see(inReview(1));
    expect(s.posted.length).toBe(2);
    await s.see(atWork);
    s.restart();
    await s.see(inReview(1));
    expect(s.posted.length).toBe(3);
  });

  test("reopened after done and back in review with the same delivery, it wakes", async () => {
    const s = server();
    await s.see(inReview(1));
    await s.see(done);
    await s.see(inReview(1));
    expect(s.posted.length).toBe(3);
  });

  test("an outcome still waiting when the server restarts is told after it, even on an old row", async () => {
    const s = server({ quietMs: 60_000 });
    s.observe(inReview(1));
    s.restart({ quietMs: 1 });
    const old = inReview(1, { updatedAt: new Date(Date.now() - 3_600_000).toISOString() });
    await s.see(old);
    s.restart();
    await s.see(old);
    expect(s.posted.length).toBe(1);
  });

  test("a chat route that throws does not count as told", async () => {
    const s = server();
    s.answer("throw");
    await s.see(inReview(1));
    s.answer(200);
    await s.see(inReview(1));
    expect(s.posted.length).toBe(1);
  });

  test("a wake the chat route refused is not taken as told", async () => {
    const s = server();
    s.answer(500);
    await s.see(inReview(1));
    s.answer(200);
    await s.see(inReview(1));
    expect(s.posted.length).toBe(1);
  });
});
