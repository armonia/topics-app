/**
 * The landing path marks and its alarm, through the real entry points: the CI phase writes `entered` and
 * `ci_green`, the task service writes `landed` once, and the sweep after a land raises a silent CI-phase card.
 *
 * @covers LAND-16
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { CardPullRequestReader } from "../services/card-pull-request";
import { parseCardPullRequest } from "../services/card-pull-request";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { landingPathReport } from "../services/landing-path";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => {
  db = freshDb(); svc = createTaskService(db);
  db.run("CREATE TABLE IF NOT EXISTS activity_log (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, category TEXT NOT NULL, level TEXT, title TEXT NOT NULL, detail TEXT, entity_type TEXT, entity_id TEXT, actor TEXT, session_key TEXT, metadata TEXT)");
});

const marks = (id: string) => (db.query("SELECT title FROM activity_log WHERE category = 'landing-path' AND entity_id = ? ORDER BY timestamp, rowid").all(id) as Array<{ title: string }>).map((r) => r.title);

const pullRequest = (queued: boolean): CardPullRequestReader => async () =>
  ({ ok: true, value: parseCardPullRequest({ number: 7, state: "OPEN", mergeQueueEntry: queued ? { state: "QUEUED" } : null }) });
const githubSilent: CardPullRequestReader = async () => ({ ok: false, error: "gh: timeout" });

function cardInPhase(cardPullRequest?: CardPullRequestReader) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: () => null,
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => { await gate; return { measured: ids, conflicts: [], verdict: "pass" }; },
    integrationCollectMs: 1,
    cardPullRequest,
  });
  const task = svc.create({ text: "ship the thing", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  const bar = JSON.stringify([{ name: UNIT_CI_CHECK.cmd, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def', checks_json = ? WHERE id = ?").run(bar, task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  return { phase, task, release };
}

describe("landing path marks", () => {
  test("entered, ci_green and landed (once) are written by the real paths, and the report reads them", async () => {
    const { task, release } = cardInPhase();
    expect(marks(task.id)).toEqual(["entered"]);
    release();
    await Bun.sleep(100);
    expect(marks(task.id)).toEqual(["entered", "ci_green"]);
    svc.recordLandingState({ taskId: task.id, state: "landed", checkedAt: new Date().toISOString() } as never);
    svc.recordLandingState({ taskId: task.id, state: "landed", checkedAt: new Date().toISOString() } as never);
    expect(marks(task.id)).toEqual(["entered", "ci_green", "landed"]);
    expect(landingPathReport(db, Date.now() + 60_000, 7).cards).toBe(1);
  });

  test("the sweep after a land raises a CI-phase card silent past the limit, with its cause", async () => {
    const { phase, task } = cardInPhase();
    expect(await phase.raiseStalledPath(Date.now() + 30 * 60_000)).toBe(0);
    expect(await phase.raiseStalledPath(Date.now() + 90 * 60_000)).toBe(1);
    const ask = (db.query("SELECT human_ask FROM tasks WHERE id = ?").get(task.id) as { human_ask: string }).human_ask;
    expect(ask).toContain("Fase CI ferma");
    expect(ask).toContain("coda");
    await phase.sweepAfterLand();
    expect(await phase.raiseStalledPath(Date.now() + 90 * 60_000)).toBe(0);
  });

  const later = () => Date.now() + 90 * 60_000;
  const askOf = (id: string) => (db.query("SELECT human_ask FROM tasks WHERE id = ?").get(id) as { human_ask: string | null }).human_ask;
  /** The card the server's queue no longer holds, still in the CI column: the only one that can be "lost". */
  async function cardOutOfServerQueue(cardPullRequest: CardPullRequestReader) {
    const c = cardInPhase(cardPullRequest);
    c.release();
    await Bun.sleep(100);
    db.run("UPDATE tasks SET status = 'review', stage = 'ci', land_intent = 'human', land_intent_at = ?, human_ask = NULL WHERE id = ?", [new Date().toISOString(), c.task.id]);
    expect(c.phase.pending(c.task.projectId)).not.toContain(c.task.id);
    return c;
  }
  const oldAsk = "Fase CI ferma da 61 min (oltre 60): non è più in coda sul server (coda persa o card tolta)";

  test("a silent card whose pull request is in GitHub's merge queue raises no question", async () => {
    const { phase, task } = await cardOutOfServerQueue(pullRequest(true));
    expect(await phase.raiseStalledPath(later())).toBe(0);
    expect(askOf(task.id)).toBeNull();
  });

  test("a silent card in neither queue raises the alarm", async () => {
    const { phase, task } = await cardOutOfServerQueue(pullRequest(false));
    expect(await phase.raiseStalledPath(later())).toBe(1);
    expect(askOf(task.id)).toContain("coda persa");
  });

  test("a GitHub read that fails never claims a lost queue", async () => {
    const { phase, task } = await cardOutOfServerQueue(githubSilent);
    await phase.raiseStalledPath(later());
    expect(askOf(task.id) ?? "").not.toContain("coda persa");
  });

  test("a stall question already raised is taken down once the pull request is queued", async () => {
    const { phase, task } = cardInPhase(pullRequest(true));
    svc.update({ taskId: task.id, actor: "human", by: "system", projectId: task.projectId, patch: { humanAsk: oldAsk } });
    expect(await phase.raiseStalledPath(later())).toBe(0);
    expect(askOf(task.id)).toBeNull();
  });

  test.each([
    ["another question survives a queued pull request", true, "Guarda la schermata e approva"],
    ["a stall question survives a pull request out of the queue", false, oldAsk],
  ])("%s", async (_name, queued, text) => {
    const { phase, task } = cardInPhase(pullRequest(queued));
    svc.update({ taskId: task.id, actor: "human", by: "system", projectId: task.projectId, patch: { humanAsk: text } });
    await phase.raiseStalledPath(later());
    expect(askOf(task.id)).toBe(text);
  });
});
