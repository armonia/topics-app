/** @covers LAND-14 */
/** An `unpushed` card is judged against the published main, one by one. */
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createTaskService } from "./tasks";
import { freshDb } from "./tasks-test-db";
import { pushMainToOrigin } from "./main-on-origin";
import { settleUnpushedCards } from "./unpushed-lands-settle";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

test("two unpushed cards, main on origin holds one merge: one landed and closed, one unlanded and still in review", async () => {
  const root = mkdtempSync(join(tmpdir(), "usl-"));
  try {
    const origin = join(root, "origin.git"); const work = join(root, "work");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
    spawnSync("git", ["clone", "-q", origin, work], { env: gitEnv() });
    for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(work, "config", k, v);
    git(work, "checkout", "-q", "-b", "main");
    writeFileSync(join(work, "a"), "1"); git(work, "add", "a"); git(work, "commit", "-qm", "base");
    git(work, "push", "-q", "origin", "main");

    const db = freshDb(); const svc = createTaskService(db);
    const mk = () => { const t = svc.create({ projectId: "pX", text: "card" }); db.prepare("UPDATE tasks SET status = 'review', landing_state = 'unpushed' WHERE id = ?").run(t.id); return t.id; };
    const good = mk(); const lost = mk();
    const branch = (id: string, file: string, merge: boolean) => {
      git(work, "checkout", "-q", "-b", `b-${file}`, "main");
      writeFileSync(join(work, file), file); git(work, "add", file); git(work, "commit", "-qm", file);
      const sha = git(work, "rev-parse", "HEAD");
      git(work, "checkout", "-q", "main");
      if (merge) git(work, "merge", "--no-ff", "-qm", `merge task ${id}: ${file}`, `b-${file}`);
      db.prepare("UPDATE tasks SET delivery_commit = ? WHERE id = ?").run(sha, id);
    };
    branch(good, "g", true);
    branch(lost, "l", false);
    expect(await pushMainToOrigin(work)).toEqual({ ok: true, pushed: 2 });

    const cards = [good, lost].map((id) => ({ id, deliveryCommit: (db.prepare("SELECT delivery_commit AS c FROM tasks WHERE id = ?").get(id) as { c: string }).c }));
    const out = await settleUnpushedCards({
      repo: work, cards,
      onLanded: (c) => { svc.recordLandingState({ taskId: c.id, state: "landed", checkedAt: "now", witnessed: true }); svc.settleLanded({ taskId: c.id, by: "system", reason: "x" }); },
      onRest: () => {},
      onUnlanded: (c) => svc.recordLandingState({ taskId: c.id, state: "unlanded", checkedAt: "now" }),
    });
    expect(out).toEqual({ landed: 1, unlanded: 1, unknown: 0 });
    expect(svc.get(good)?.task.status).toBe("done");
    expect(svc.get(good)?.task.landingState).toBe("landed");
    expect(svc.get(lost)?.task.status).toBe("review");
    expect(svc.get(lost)?.task.landingState).toBe("unlanded");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** @covers LAND-05 */
test("an open card with a commit left on its branch is not closed by the push of main", async () => {
  const root = mkdtempSync(join(tmpdir(), "usl-rest-"));
  try {
    const origin = join(root, "origin.git"); const work = join(root, "work");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
    spawnSync("git", ["clone", "-q", origin, work], { env: gitEnv() });
    for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(work, "config", k!, v!);
    const commit = (file: string) => { writeFileSync(join(work, file), file); git(work, "add", file); git(work, "commit", "-qm", file); return git(work, "rev-parse", "HEAD"); };
    git(work, "checkout", "-q", "-b", "main");
    commit("base");
    git(work, "checkout", "-q", "-b", "topics/card");
    const delivered = commit("one");
    git(work, "checkout", "-q", "main");
    git(work, "merge", "--no-ff", "-qm", "merge task c1: one", "topics/card");
    git(work, "checkout", "-q", "topics/card");
    const rest = commit("two");
    git(work, "checkout", "-q", "main");
    git(work, "push", "-q", "origin", "main");

    const said: string[] = [];
    const out = await settleUnpushedCards({
      repo: work,
      cards: [{ id: "c1", deliveryCommit: delivered, openBranch: "topics/card" }],
      onLanded: () => { said.push("landed"); },
      onUnlanded: () => { said.push("unlanded"); },
      onRest: (_card, sha) => { said.push(sha); },
    });
    expect(said).toEqual([rest]);
    expect(out).toEqual({ landed: 0, unlanded: 1, unknown: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
