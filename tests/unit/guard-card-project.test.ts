/**
 * A fault card is born on the project that can cure it, one per fault: the
 * three CI cases (one orphaned job reported from three runners) end as ONE
 * card on topics-app, even when the first report landed somewhere else.
 * @covers BOARD-CURE-01
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "../../server/routes/tasks";
import { call, freshDb, makeCtx } from "../../server/routes/tasks-test-support";
import { ciFaultSignature } from "../../server/services/card-cure-project";
import { projectIdForPath } from "../../shared/board-base";

const root = mkdtempSync(join(tmpdir(), "cure-project-"));
const TOPICS = join(root, "topics-app");
const OTHER = join(root, "casa");
mkdirSync(join(TOPICS, ".github", "workflows"), { recursive: true });
mkdirSync(OTHER, { recursive: true });
writeFileSync(join(TOPICS, ".github", "workflows", "ci.yml"), "name: CI\n");
const TOPICS_BOARD = projectIdForPath(TOPICS);
const OTHER_BOARD = projectIdForPath(OTHER);
// The rule is part of the automatic-birth gate: a run that switched the gate off would test nothing.
const gateBefore = process.env.TOPICS_AUTOMATION_GATE;
delete process.env.TOPICS_AUTOMATION_GATE;
afterAll(() => {
  if (gateBefore !== undefined) process.env.TOPICS_AUTOMATION_GATE = gateBefore;
  rmSync(root, { recursive: true, force: true });
});

/**
 * The three reports as the maintainer posts them: a monitored cause per runner,
 * a title that never says "orphan", the repo named in the description.
 */
const CASES = ["a-1", "b-2", "3"].map((n, i) => {
  const runner = `node-${n}`;
  return {
    text: `Job di CI vivo sul nodo ma chiuso su GitHub: ${runner}`,
    description: `Runner.Worker pid ${4100 + i} di acme/topics-app su ${runner}`,
    createdBy: "cron:maintainer",
    fingerprint: `guasto-maint-ci-orfano-${runner}`,
  };
});

describe("fault cards land on the project that can cure them", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    delete process.env.TOPICS_AUTOMATION_GATE;
    db = freshDb();
    db.run("INSERT INTO projects (id, name, path) VALUES ('p1', 'topics-app', ?), ('p2', 'casa', ?)", [TOPICS, OTHER]);
    router = createTasksRouter(makeCtx(db, []));
  });

  /** Opened by an agent standing on the wrong board. */
  const open = async (body: Record<string, unknown>) => {
    const res = (await call(router, "POST", `/api/boards/${OTHER_BOARD}/tasks`, { createdBy: "agent:test", kind: "product", ...body }, {}))!; // headers given: not the interface
    return { status: res.status, body: await res.json() };
  };
  const cards = () => db.query("SELECT id, project_id FROM tasks").all() as Array<{ id: string; project_id: string }>;

  test("the three CI cases are one card on topics-app", async () => {
    const first = await open(CASES[0]!);
    expect(first.status).toBe(201);
    // The report names the repo: the card is born there, not where it was opened.
    expect(cards()).toEqual([{ id: first.body.id, project_id: TOPICS_BOARD }]);

    for (const report of CASES.slice(1)) {
      const again = await open(report);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ merged: true, id: first.body.id });
    }
    expect(cards()).toEqual([{ id: first.body.id, project_id: TOPICS_BOARD }]);
    const notes = db.query("SELECT content FROM task_comments WHERE task_id = ? AND kind = 'service'").all(first.body.id) as Array<{ content: string }>;
    for (const report of CASES.slice(1)) expect(notes.some((n) => n.content.includes(report.text))).toBe(true);
  });

  test("a fault that comes back in the same words reopens its concluded card", async () => {
    const first = await open(CASES[0]!);
    db.run("UPDATE tasks SET status = 'done', done_actor = 'system', completed_at = ? WHERE id = ?", [new Date().toISOString(), first.body.id]);
    expect((await open(CASES[0]!)).body).toMatchObject({ merged: true, id: first.body.id, status: "todo" });
  });

  test("a report that cannot name the cure is moved by the next one, unasked", async () => {
    const first = await open({ ...CASES[0]!, description: "Il job resta appeso." });
    expect(cards()).toEqual([{ id: first.body.id, project_id: OTHER_BOARD }]);
    await open(CASES[1]!);
    expect(cards()).toEqual([{ id: first.body.id, project_id: TOPICS_BOARD }]);
  });

  test("a card already open on the wrong board under its runner key is taken and moved", async () => {
    db.run("INSERT INTO tasks (id, project_id, text, status, fingerprint, created_at, updated_at) VALUES ('old', ?, ?, 'todo', ?, '2026-12-01', '2026-12-01')", [OTHER_BOARD, CASES[0]!.text, CASES[0]!.fingerprint]);
    db.run("UPDATE tasks SET description = ? WHERE id = 'old'", [CASES[0]!.description]);
    const again = await open(CASES[1]!);
    expect(again.body).toMatchObject({ merged: true, id: "old" });
    expect(cards()).toEqual([{ id: "old", project_id: TOPICS_BOARD }]);
  });

  test("in any order the card is on topics-app, and there is one", async () => {
    for (const report of [...CASES].reverse()) await open(report);
    expect(cards().map((c) => c.project_id)).toEqual([TOPICS_BOARD]);
  });

  test("the agent tool route follows the same rule", async () => {
    for (const report of CASES) {
      const res = (await call(router, "POST", "/api/sessions/s1/tasks", report))!;
      expect(res.status).toBeLessThan(300);
    }
    expect(cards().map((c) => c.project_id)).toEqual([TOPICS_BOARD]);
  });

  test("the same words about two repos stay two cards", async () => {
    await open({ ...CASES[0]!, cure_repo: "topics-app" });
    await open({ ...CASES[1]!, description: "altro repo", cure_repo: "casa" });
    expect(cards().map((c) => c.project_id).sort()).toEqual([TOPICS_BOARD, OTHER_BOARD].sort());
  });

  test("every wording of the orphaned job is one signature", () => {
    const [a, b] = CASES;
    expect(ciFaultSignature(a!.text, a!.fingerprint)).toBe("orphan-job");
    expect(ciFaultSignature(b!.text)).toBe("orphan-job");
    expect(ciFaultSignature("Runner box-1 holds a worker on a closed job")).toBe("orphan-job");
    expect(ciFaultSignature("Orphaned CI job on runner host-3")).toBe("orphan-job");
    expect(ciFaultSignature("x", "fault-maint-ci-orfano-box-1")).toBe("orphan-job");
    expect(ciFaultSignature("Disco pieno sul runner box-1", "guasto-maint-disk-box-1")).not.toBe("orphan-job");
  });

  /** The real producer: the create carries no description, an update sends it right after. */
  const produce = async (report: (typeof CASES)[number]) => {
    const { description, ...bare } = report;
    const created = await open(bare);
    const sent = await patch(created.body.id, { description });
    expect(sent.status).toBe(200);
    return created.body.id as string;
  };
  /** Automation still calls the board it opened the card on. */
  const patch = async (id: string, body: Record<string, unknown>) => {
    const res = (await call(router, "PATCH", `/api/boards/${OTHER_BOARD}/tasks/${id}`, body, {}))!;
    return { status: res.status, body: await res.json() };
  };
  const live = () => db.query("SELECT id, project_id, status, fingerprint FROM tasks WHERE archived = 0").all() as Array<{ id: string; project_id: string; status: string; fingerprint: string }>;
  /** The same maintainer on a runner of another repo. */
  const elsewhere = { ...CASES[0]!, text: "Job di CI vivo sul nodo ma chiuso su GitHub: node-c-1", description: "Runner.Worker pid 7 di acme/casa su node-c-1", fingerprint: "guasto-maint-ci-orfano-node-c-1" };

  test("create without description, then the update: two runners of one repo and one of another", async () => {
    for (const report of [CASES[0]!, CASES[1]!, elsewhere]) await produce(report);
    expect(live().map((c) => [c.project_id, c.fingerprint]).sort()).toEqual([
      [OTHER_BOARD, `ci-fault:${OTHER_BOARD}:orphan-job`],
      [TOPICS_BOARD, `ci-fault:${TOPICS_BOARD}:orphan-job`],
    ].sort());
  });

  test("creates that have no description yet are never merged by their look-alike titles", async () => {
    const { description: _a, ...a } = CASES[0]!;
    const { description: _b, ...b } = elsewhere;
    await open(a);
    await open(b);
    expect(live()).toHaveLength(2);
  });

  test("the shared card closes only when every runner has recovered", async () => {
    const ids: string[] = [];
    for (const report of CASES) ids.push(await produce(report));
    const [card] = live();
    expect(live()).toHaveLength(1);
    for (const id of [ids[1]!, ids[1]!, ids[0]!]) {
      expect((await patch(id, { status: "done" })).status).toBe(200);
      expect(live()[0]!.status).not.toBe("done");
    }
    expect((await patch(ids[2]!, { status: "done" })).status).toBe(200);
    expect(live()).toMatchObject([{ id: card!.id, status: "done" }]);
  });

  test("a runner that reports again gets its own id back, and fails again", async () => {
    const first = await produce(CASES[0]!);
    const second = await produce(CASES[1]!);
    await patch(second, { status: "done" });
    const { description: _d, ...again } = CASES[1]!;
    expect((await open(again)).body).toMatchObject({ merged: true, id: second });
    await patch(first, { status: "done" });
    expect(live()[0]!.status).not.toBe("done");
  });

  test("a fault that comes back reopens its closed card", async () => {
    const first = await produce(CASES[0]!);
    await patch(first, { status: "done" });
    await produce(CASES[0]!);
    expect(live()).toMatchObject([{ id: first, status: "todo" }]);
  });

  test("the work on the cure, with a key of its own, is not the fault", async () => {
    await produce(CASES[0]!);
    const cureWork = await open({ text: "Autocura del job CI orfano sul runner", description: "topics-app", fingerprint: "retro-ci-orfano-autocura" });
    expect(cureWork.status).toBe(201);
    expect(live()).toHaveLength(2);
    expect(ciFaultSignature("Autocura del job CI orfano", "retro-ci-orfano-autocura")).toBeNull();
  });

  test("only the runner name is ignored: two different faults stay apart", () => {
    expect(ciFaultSignature("Disco pieno sul runner box-1")).toBe(ciFaultSignature("Disco pieno sul runner box-2"));
    expect(ciFaultSignature("Disco pieno sul runner box-1")).not.toBe(ciFaultSignature("Runner box-1 offline"));
    expect(ciFaultSignature("Fix the login redirect loop")).toBeNull();
  });
});
