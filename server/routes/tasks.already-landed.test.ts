/**
 * A commit already on main beats the unmeasured-delivery gate.  @covers LAND-05
 *
 * 26/11: card 1178675b sat in review re-offering a land every 10 minutes
 * because `unmeasuredStop` ran BEFORE anyone asked whether the delivery had
 * already landed — PR #1710 had merged it on GitHub hours earlier, checks
 * null and all. Here: a proven commit closes the card without ever asking
 * for the measure; an unproven one is refused exactly as before.
 */
import { test, expect, describe } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

async function setup(proof: string | null, times = 1, outside: string | null = null) {
  const db = freshDb(); const broadcasts: unknown[] = [];
  const merges: string[] = [];
  const autoMerge = {
    tryMerge: async (id: string) => { merges.push(id); return { status: "skipped", code: "auto-land-stopped", reason: "stopped" }; },
    buildClient: async () => ({ code: 0, stderr: "" }),
    landRepoPath: () => "/repo",
  } as any;
  const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
    autoMerge,
    alreadyLandedProof: async () => proof,
    workOnMain: async () => "there",
    branchOutsideMain: async () => (outside === "unknown" ? undefined : outside),
    stampLanding: async (taskId, verdict) => {
      createTaskService(db).recordLandingState({ taskId, state: verdict as any, checkedAt: new Date().toISOString() });
    },
  });
  db.run("INSERT INTO topics (id) VALUES ('top-already')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  db.prepare(
    "UPDATE tasks SET assigned_topic_id='top-already', status='review', delivery_branch='topics/y', delivery_commit='bdfcf0cbaa', checks_state=NULL, checks_json=NULL WHERE id = ?",
  ).run(t.id);
  db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks) VALUES ('pX', ?)",
    [JSON.stringify([{ name: "gates", cmd: "true" }])]);
  for (let i = 0; i < times; i++) {
    await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((r) => setTimeout(r, 50));
    // Push the first line past the 10 s retry window: only `once` can stop the repeat now.
    db.prepare("UPDATE task_comments SET created_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), t.id);
  }
  const after = createTaskService(db).get(t.id)!;
  const said = after.comments.map((c) => c.content).join(" ");
  return { after, said, merges };
}

describe("il land chiude senza misura quando il commit è già su main", () => {
  test("checks nullo ma commit già provato su main → landed e done, nessun rifiuto", async () => {
    const { after, said, merges } = await setup("bdfcf0cbaa0011");
    expect(after.task.status).toBe("done");
    expect(after.task.landingState).toBe("landed");
    expect(said).toContain("Già su main");
    expect(said).not.toContain("Land rifiutato");
    expect(merges).toEqual([]); // no measure, no merge attempt: the proof alone closes it
  });

  test("checks nullo e commit NON provato su main → non fonde: la barra viene accodata", async () => {
    const { after, said, merges } = await setup(null);
    expect(after.task.status).toBe("review");
    expect(said).toContain("accodato la barra");
    expect(merges).toEqual([]);
  });

  test("secondo commit del ramo fuori da main → la card non si chiude e non fonde da sola", async () => {
    const { after, said, merges } = await setup("bdfcf0cbaa0011", 1, "a11fee0000aa");
    expect(after.task.status).toBe("review");
    expect(after.task.landingState).not.toBe("landed");
    expect(said).toContain("a11fee0000");
    expect(merges).toEqual([]);
  });

  test("git non risponde sul resto del ramo → si aspetta e la decisione di land resta", async () => {
    const { after, said, merges } = await setup("bdfcf0cbaa0011", 1, "unknown");
    expect(after.task.status).toBe("review");
    expect(after.task.landingState).not.toBe("landed");
    expect(after.task.landIntent).toBe("human");
    expect(said).not.toContain("non si chiude");
    expect(merges).toEqual([]);
  });

  test("due land rifiutati per lo stesso commit e motivo scrivono una sola riga", async () => {
    const { after } = await setup(null, 2);
    expect(after.comments.filter((c) => c.content.includes("ho accodato la barra")).length).toBe(1);
  });
});
