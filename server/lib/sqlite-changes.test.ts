/**
 * A deletion watches every table with triggers (`chat-rows.ts`). Whoever decides
 * on `.changes` meanwhile must get the same answer as with no watch: on Bun
 * 1.4.2 `.changes` also counts the rows a trigger writes.
 *
 * @covers CHAT-DELETE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { commitRound, takeLease } from "../mail/inbox/store";
import { createScheduleEngine, type ActionExecutor } from "../schedule/engine";
import { createDeliveryRegistry } from "../schedule/deliver/registry";
import { beginWatch, endWatch } from "./chat-rows";
import type { AppContext } from "../types";

const ROOT = testTmpDir("sqlite-changes");
let ctx: AppContext;
beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
});
afterAll(() => cleanupTestDataDir(ROOT));

const NOW = new Date("2026-01-01T00:10:00.000Z");

/** Everything that answers from `.changes`, on rows named after `tag`. */
function decisions(tag: string) {
  const db = ctx.db;
  const deliveries = createDeliveryRegistry(db, () => NOW);
  const claimed = [deliveries.claim(`c-${tag}`, "mail"), deliveries.claim(`c-${tag}`, "mail")];
  deliveries.hold(`h-${tag}`, "mail", {});
  const started = [deliveries.start(`h-${tag}`), deliveries.start(`h-${tag}`)];
  const leased = [takeLease(db, tag, "one", NOW, 60_000), takeLease(db, tag, "two", NOW, 60_000)];
  const message = {
    id: `m-${tag}`, threadId: "t", messageId: "<m@t>", inReplyTo: null, from: "a@example.test", to: ["b@example.test"],
    subject: "s", snippet: "x", authResults: null, sentAt: NOW.toISOString(), receivedAt: NOW.toISOString(),
  };
  const fresh = [1, 2].map(() => commitRound(db, { mailbox: tag, messages: [message], cursor: null, now: NOW, isOwn: () => false }).length);

  db.run(
    "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
    [tag, tag, JSON.stringify({ kind: "every", minutes: 10 }),
      JSON.stringify({ kind: "command", argv: ["true"], stdin: null, cwd: null, env: {}, timeoutSec: 60 }),
      NOW.toISOString(), NOW.toISOString(), NOW.toISOString()],
  );
  let launched = 0;
  const command: ActionExecutor = { atomic: false, start: () => (launched++, { status: "running", processRef: "p" }) };
  const tick = createScheduleEngine(db, { executors: { command }, now: () => NOW }).tick();
  const runs = db.query("SELECT status FROM scheduled_job_runs WHERE job_id = ?").all(tag) as Array<{ status: string }>;
  db.run("UPDATE scheduled_jobs SET enabled = 0 WHERE id = ?", [tag]);

  return { claimed, started, leased, fresh, launched, ticked: [tick.created.length, tick.started.length], runs: runs.map((r) => r.status) };
}

const EXPECTED = {
  claimed: [true, false], started: [true, false], leased: [true, false], fresh: [1, 0],
  launched: 1, ticked: [0, 1], runs: ["running"],
};

describe("`.changes` while a deletion watches the tables", () => {
  test("claim, start, the mailbox lease, new mail and a scheduled run answer as with no watch", () => {
    expect(decisions("off")).toEqual(EXPECTED);
    const watch = beginWatch(ctx.db);
    try {
      expect(decisions("on")).toEqual(EXPECTED);
    } finally {
      endWatch(ctx.db, watch);
    }
  });

  test("every way of writing counts the rows of the statement alone", () => {
    ctx.db.run("CREATE TABLE said (x TEXT)");
    const watch = beginWatch(ctx.db);
    try {
      const insert = "INSERT INTO said VALUES ('a')";
      expect([
        ctx.db.run(insert).changes,
        ctx.db.exec(insert).changes,
        ctx.db.query(insert).run().changes,
        ctx.db.query(insert).run().changes, // the cached statement again
        ctx.db.prepare(insert).run().changes,
        ctx.db.run("UPDATE said SET x = 'b'").changes,
        ctx.db.run("UPDATE said SET x = 'c' WHERE x = 'nobody'").changes,
      ]).toEqual([1, 1, 1, 1, 1, 5, 0]);
    } finally {
      endWatch(ctx.db, watch);
      ctx.db.run("DROP TABLE said");
    }
  });
});
