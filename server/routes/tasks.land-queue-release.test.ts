/**
 * A land the merge queue merged asks for the release.  @covers RELEASE-09
 *
 * 15-17/12: every land went through GitHub's merge queue. The queue merged the
 * pull request, the next land found it on main (`tasks-land-proof.ts`, the
 * "already on main" proof) and closed the card, and nobody asked for a release: 68 pull requests
 * on main, production still on 15/12. Here: the card closed by the proof asks
 * for ONE release of the newest main (`null`, read from origin) and says so in
 * its thread; a card with no proof asks for nothing.
 */
import { test, expect, describe } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

type Answer = "started" | "already" | "off";

async function setup(proof: string | null, answer: Answer) {
  const db = freshDb(); const broadcasts: unknown[] = [];
  const releases: Array<[string, string | null]> = [];
  const autoMerge = {
    tryMerge: async () => ({ status: "skipped", code: "auto-land-stopped", reason: "stopped" }),
    buildClient: async () => ({ code: 0, stderr: "" }),
    landRepoPath: () => "/repo",
  } as any;
  const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
    autoMerge,
    alreadyLandedProof: async () => proof,
    workOnMain: async () => "there",
    releaseMain: async (repo, commit) => { releases.push([repo, commit]); return answer; },
    stampLanding: async (taskId, verdict) => {
      createTaskService(db).recordLandingState({ taskId, state: verdict as any, checkedAt: new Date().toISOString() });
    },
  });
  db.run("INSERT INTO topics (id) VALUES ('top-queue')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  db.prepare(
    "UPDATE tasks SET assigned_topic_id='top-queue', status='review', delivery_branch='topics/q', delivery_commit='c0ffee1234', checks_state=NULL, checks_json=NULL WHERE id = ?",
  ).run(t.id);
  db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks) VALUES ('pX', ?)",
    [JSON.stringify([{ name: "gates", cmd: "true" }])]);
  await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
  await new Promise((r) => setTimeout(r, 50));
  const after = createTaskService(db).get(t.id)!;
  return { after, said: after.comments.map((c) => c.content).join(" "), releases };
}

describe("una land unita dalla merge queue avvia il rilascio", () => {
  test("già su main → chiusa e UN rilascio del main più recente, scritto nel thread", async () => {
    const { after, said, releases } = await setup("c0ffee1234aa", "started");
    expect(after.task.status).toBe("done");
    expect(said).toContain("Già su main");
    expect(releases).toEqual([["/repo", null]]);
    expect(said).toContain("Rilascio avviato");
  });

  test("main già nella release o già chiesto → nessun secondo rilascio, e il thread lo dice", async () => {
    const { said, releases } = await setup("c0ffee1234aa", "already");
    expect(releases).toEqual([["/repo", null]]);
    expect(said).toContain("Nessun secondo rilascio");
    expect(said).not.toContain("Rilascio avviato");
  });

  test("fuori dalla modalità release → nessuna riga di rilascio", async () => {
    const { after, said } = await setup("c0ffee1234aa", "off");
    expect(after.task.status).toBe("done");
    expect(said).not.toContain("Rilascio");
  });

  test("nessuna prova che sia su main → nessun rilascio chiesto", async () => {
    const { after, releases } = await setup(null, "started");
    expect(after.task.status).toBe("review");
    expect(releases).toEqual([]);
  });
});
