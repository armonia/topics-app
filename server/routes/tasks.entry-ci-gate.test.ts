/**
 * A board with no commands of its own holds a delivery out of review until the
 * pull request CI of its commit is green.  @covers KANBAN-RECON-05
 *
 * The real router, delivery PATCH and legs; `gh` and `git` are one door.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";
import { REVIEW_CI_DEADLINE_MS } from "../services/review-ci-gate";

const COMMIT = "abc1234";
const RUNNING = { state: "OPEN", headRefOid: COMMIT, statusCheckRollup: [{ name: "unit", status: "IN_PROGRESS", conclusion: "" }] };
const concluded = (conclusion: string) => ({ state: "OPEN", headRefOid: COMMIT, statusCheckRollup: [{ name: "unit (7)", status: "COMPLETED", conclusion }] });

async function board(initial: object | null, over: Record<string, unknown> = {}) {
  const db = freshDb();
  const gh = { pr: initial, reads: 0 };
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    taskDeliveryRef: async () => ({ branch: "topics/auto", commit: COMMIT }),
    integrationRepo: async () => "/repo",
    entryCiPollMs: 10,
    reviewCiRun: async (argv: string[]) => {
      if (argv[0] !== "gh") return { code: 0, out: ".github/workflows/ci.yml\n" };
      gh.reads += 1;
      return gh.pr ? { code: 0, out: JSON.stringify(gh.pr) } : { code: 1, out: "" };
    },
    ...over,
  } as never);
  db.run("INSERT INTO topics (id) VALUES ('top-s1')");
  const { id } = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna" }))!.json();
  await call(router, "POST", `/api/sessions/s1/tasks/${id}/comments`, { content: "fatto" });
  db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'top-s1' WHERE id = ?", [id]);
  const deliver = async () => (await call(router, "PATCH", `/api/sessions/s1/tasks/${id}`, { status: "review", summary: "fatto", legMs: 100 }))!;
  const read = async () => (await (await call(router, "GET", `/api/sessions/s1/tasks/${id}`))!.json()) as { task: { status: string }; comments: { content: string }[] };
  const said = async () => (await read()).comments.map((c) => c.content).join("\n");
  const status = async () => (await read()).task.status;
  return { db, id, gh, deliver, status, said };
}

async function until(what: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 4000;
  while (!(await what()) && Date.now() < end) await Bun.sleep(10);
  expect(await what()).toBe(true);
}

describe("the door of review on a board with no commands", () => {
  test("a red pull request is refused with the check's name", async () => {
    const b = await board(concluded("FAILURE"));
    const answer = await b.deliver();
    expect(answer.status).toBe(409);
    expect(((await answer.json()) as { error: string }).error).toContain("unit (7)");
    expect(await b.status()).toBe("in_progress");
  });

  test("a pull request in conflict with main is refused", async () => {
    const b = await board({ ...RUNNING, mergeable: "CONFLICTING" });
    const answer = await b.deliver();
    expect(answer.status).toBe(409);
    expect(await b.status()).toBe("in_progress");
  });

  test("a CI still running keeps the card out of review, and green lets it in by itself", async () => {
    const b = await board(RUNNING);
    expect((await b.deliver()).status).toBe(202);
    expect(await b.status()).toBe("in_progress");
    b.gh.pr = concluded("SUCCESS");
    await until(async () => (await b.status()) === "review");
  });

  test("a red that arrives after the request was answered keeps the card with its agent", async () => {
    const b = await board(RUNNING);
    expect((await b.deliver()).status).toBe(202);
    b.gh.pr = concluded("FAILURE");
    await until(async () => (await b.said()).includes("check `unit (7)`"));
    expect(await b.status()).toBe("in_progress");
  });

  test("green on the delivered commit enters review at once", async () => {
    const b = await board(concluded("SUCCESS"));
    expect((await b.deliver()).status).toBe(200);
    expect(await b.status()).toBe("review");
  });

  test("the wait ends: past its deadline the card enters review and says a person decides", async () => {
    const b = await board(RUNNING);
    // As left by a wait begun before a restart, an hour ago.
    b.db.run("UPDATE tasks SET review_wait_key = ?, review_wait_until = ? WHERE id = ?", [`pr:${COMMIT}`, new Date(Date.now() - REVIEW_CI_DEADLINE_MS).toISOString(), b.id]);
    expect((await b.deliver()).status).toBe(200);
    expect(await b.status()).toBe("review");
    expect(await b.said()).toContain("tocca a una persona");
  });

  test("no pull request: it enters as before, and the card says so", async () => {
    const b = await board(null);
    expect((await b.deliver()).status).toBe(200);
    expect(await b.said()).toContain("non letta");
  });

  test("a delivery lookup that never answers does not hold the reply, and the card says the CI was not read", async () => {
    const b = await board(concluded("FAILURE"), { taskDeliveryRef: () => new Promise(() => {}), stepTimeoutMs: 40 });
    expect((await b.deliver()).status).toBe(200);
    expect(await b.said()).toContain("non letta");
  });

  test("a board with its own commands is not asked about the pull request", async () => {
    const b = await board(concluded("FAILURE"));
    b.db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks) VALUES ((SELECT project_id FROM tasks WHERE id = ?), ?)", [b.id, JSON.stringify([{ name: "bar", cmd: "exit 0" }])]);
    expect((await b.deliver()).status).toBe(200);
    expect(b.gh.reads).toBe(0);
  });
});
