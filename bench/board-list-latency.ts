/**
 * Server time of the project board list (`GET /api/boards/:id/tasks?doneLimit=120`)
 * on a synthetic database shaped like the real one (2026-12-16: 9,039 tasks,
 * 151,794 task comments, 817 with media, 191 tasks with a rejected preview).
 *
 *   bun bench/board-list-latency.ts build <db-file>
 *   bun bench/board-list-latency.ts run <db-file> [--n 200] [--dump <dir>]
 *
 * `build` writes the database through the real migration chain. `run` times
 * the list as the route builds it (service + `toProjectListTask` + JSON), prints
 * p50/p95 and the time of each SQL statement, and with `--dump` writes the JSON
 * answers used to compare two builds byte for byte.
 *
 * Shares measured read-only on the real database:
 *  - biggest board: 5,467 tasks, 2,833 of them steps;
 *  - its 200 most recently closed roots carry 18,509 comments (6,197 outside
 *    the status/service kinds, 40 with media, 3.4 MB of text);
 *  - comment kinds: service 36%, comment 31%, status 29%, delivery 4%, review-note 1%;
 *  - mean length: comment 387, delivery 645, review-note 398, service 141, status 17;
 *  - task descriptions: mean 815 characters.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dir, "..");
const BIG_PATH = "/w/Shop/big-app";
const CHILD_PATH = "/w/Shop/big-app-modules";

function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const rand = seededRandom(7);
const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const WORDS = "board card agent worktree delivery review landing preview branch commit session checks queue merge status label".split(" ");
function prose(chars: number): string {
  let out = "";
  while (out.length < chars) out += WORDS[between(0, WORDS.length - 1)] + (rand() < 0.1 ? ".\n" : " ");
  return out.slice(0, chars);
}
const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (minutes: number) => new Date(BASE_MS + minutes * 60_000).toISOString();

async function build(file: string): Promise<void> {
  if (existsSync(file)) rmSync(file);
  const work = mkdtempSync(join(tmpdir(), "board-bench-"));
  const { initDatabase, refreshPlannerStats } = await import("../server/db");
  const { boardIdOfRow } = await import("../shared/project-family");
  const db = initDatabase(ROOT, work);
  const BIG = boardIdOfRow({ path: BIG_PATH });
  const CHILD = boardIdOfRow({ path: CHILD_PATH });
  const projCols = new Set((db.query("PRAGMA table_info(projects)").all() as Array<{ name: string }>).map((c) => c.name));
  const addProject = (id: string, name: string, path: string) => {
    const cols = ["id", "name", "slug", "path", "created_at", "updated_at"].filter((c) => projCols.has(c));
    const vals: Record<string, string> = { id, name, slug: name, path, created_at: "t", updated_at: "t" };
    db.query(`INSERT INTO projects (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => vals[c]!));
  };
  addProject("row-big", "big-app", BIG_PATH);
  addProject("row-child", "big-app-modules", CHILD_PATH);
  db.run("UPDATE projects SET parent_id = 'row-big', merge_mode = 'accorpa' WHERE id = 'row-child'");
  for (let p = 0; p < 12; p++) addProject(`row-o${p}`, `other-${p}`, `/w/Other/o${p}`);
  const devCols = (db.query("PRAGMA table_info(devices)").all() as Array<{ name: string; notnull: number; dflt_value: unknown }>)
    .filter((c) => c.notnull && c.dflt_value === null && c.name !== "id").map((c) => c.name);
  db.query(`INSERT INTO devices (id, ${devCols.join(", ")}) VALUES ('dev1', ${devCols.map(() => "'dev1'").join(", ")})`).run();

  const insertTask = db.prepare(`INSERT INTO tasks (
    id, project_id, text, description, status, priority, kanban_order, created_at, completed_at, updated_at,
    parent_task_id, delivery_branch, delivery_commit, preview_image, done_actor, created_source, agent_ms,
    landing_state, preview_rejected, in_progress_at, dispatch_state
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'interface', ?, ?, ?, ?, ?)`);
  const insertComment = db.prepare("INSERT INTO task_comments (id, task_id, author, content, created_at, media, kind) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertLabel = db.prepare("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'human', 't')");
  let n = 0;
  let nc = 0;
  const KINDS: Array<[string, string, number, number]> = [
    // kind, author, share, mean length
    ["service", "system", 0.36, 141],
    ["comment", "user", 0.18, 387],
    ["comment", "system", 0.08, 300],
    ["comment", "agent", 0.05, 450],
    ["status", "dispatcher", 0.29, 17],
    ["delivery", "agent", 0.035, 645],
    ["review-note", "system", 0.01, 398],
  ];
  const pickKind = () => {
    let roll = rand();
    for (const k of KINDS) if ((roll -= k[2]) < 0) return k;
    return KINDS[0]!;
  };
  const addComments = (taskId: string, count: number, startMin: number, mediaShare: number) => {
    const shots: string[] = [];
    for (let c = 0; c < count; c++) {
      const [kind, author0, , mean] = pickKind();
      const author = rand() < 0.002 ? "guest:dev1" : author0;
      let content = prose(Math.max(5, Math.round(mean * (0.3 + rand() * 1.4))));
      if (author === "system" && kind === "comment" && rand() < 0.03) content += "\n```question\nOk?\n```";
      let media: string | null = null;
      if (rand() < mediaShare) {
        const files = Array.from({ length: between(1, 3) }, (_, i) => `/media/${taskId}-${c}-${i}.png`);
        shots.push(...files);
        media = JSON.stringify(files);
      }
      // Some comments share a timestamp: ties must keep their order.
      insertComment.run(`c${++nc}`, taskId, author, content, iso(startMin + Math.floor(c / 2)), media, kind);
    }
    return shots;
  };
  const addTask = (projectId: string, status: string, minute: number, parent: string | null, comments: number, mediaShare: number): string => {
    const id = `t${++n}`;
    const done = status === "done";
    const delivered = done && parent === null;
    const description = prose(rand() < 0.01 ? between(4000, 9000) : between(100, 1500));
    insertTask.run(
      id, projectId, prose(between(40, 160)), description, status, between(0, 4), n, iso(minute - 600),
      done ? iso(minute) : null, iso(minute), parent,
      delivered ? `task/${id}` : null, delivered ? "a".repeat(40) : null,
      delivered && rand() < 0.4 ? `/media/previews/${id}.png` : null,
      done ? "agent" : null, delivered && rand() < 0.6 ? between(60_000, 3_600_000) : 0,
      delivered ? (rand() < 0.002 ? "unlanded" : rand() < 0.6 ? "landed" : null) : null,
      null,
      status === "in_progress" ? iso(minute - 30) : null,
      status === "in_progress" ? "working" : null,
    );
    if (rand() < 0.35) insertLabel.run(id, ["bugfix", "feature", "chore"][between(0, 2)]);
    const shots = addComments(id, comments, minute - 600, mediaShare);
    if (delivered && shots.length && rand() < 0.3) {
      db.query("UPDATE tasks SET preview_rejected = ? WHERE id = ?").run(JSON.stringify([{ path: shots[0], reason: "wrong" }]), id);
    }
    return id;
  };
  const OPEN = ["backlog", "todo", "in_progress", "review"];
  db.run("BEGIN");
  // Big board: 2,600 roots, the most recent closed ones with long threads.
  const BIG_DONE = 2540;
  const bigRoots: string[] = [];
  for (let i = 0; i < BIG_DONE; i++) {
    const recent = i >= BIG_DONE - 300;
    const comments = recent ? (rand() < 0.03 ? between(300, 600) : between(30, 150)) : between(3, 35);
    bigRoots.push(addTask(BIG, "done", i * 20, null, comments, recent ? 0.004 : 0.006));
  }
  for (let i = 0; i < 60; i++) addTask(BIG, OPEN[i % 4]!, BIG_DONE * 20 + i, null, between(10, 120), 0.005);
  // 2,800 steps, on the recent roots, some of them nested one level deeper.
  for (let i = 0; i < 2800; i++) {
    const parent = rand() < 0.15 ? `t${between(n - 200, n)}` : bigRoots[bigRoots.length - 1 - between(0, 700)]!;
    addTask(BIG, rand() < 0.99 ? "done" : OPEN[between(0, 3)]!, BIG_DONE * 18 + i, parent, between(1, 12), 0.004);
  }
  // Merged child board.
  for (let j = 0; j < 300; j++) addTask(CHILD, "done", j * 150 + 7, null, between(3, 30), 0.005);
  for (let j = 0; j < 8; j++) addTask(CHILD, OPEN[j % 4]!, BIG_DONE * 20 + 100 + j, null, between(5, 40), 0.005);
  // The rest of the database.
  let p = 0;
  while (n < 9040) {
    addTask(boardIdOfRow({ path: `/w/Other/o${p % 12}` }), rand() < 0.08 ? OPEN[between(0, 3)]! : "done", n, null, between(2, 20), 0.006);
    p++;
  }
  db.run("COMMIT");
  refreshPlannerStats(db);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  mkdirSync(dirname(file), { recursive: true });
  const src = join(work, (await import("../server/lib/data-dir")).LIVE_DB_NAME);
  const fs = await import("node:fs");
  const found = existsSync(src) ? src : join(work, "data", "topics.db");
  fs.copyFileSync(found, file);
  // Windows keeps the database locked while this process lives.
  try { rmSync(work, { recursive: true, force: true }); } catch { /* left in the temp folder */ }
  const check = new Database(file);
  const count = (sql: string) => (check.query(sql).get() as { n: number }).n;
  console.log(`built ${file}: tasks=${count("SELECT COUNT(*) n FROM tasks")} comments=${count("SELECT COUNT(*) n FROM task_comments")}`
    + ` media=${count("SELECT COUNT(*) n FROM task_comments WHERE media IS NOT NULL")} rejected=${count("SELECT COUNT(*) n FROM tasks WHERE preview_rejected IS NOT NULL")}`);
}

/** Times every statement the service runs, keyed by its first words. */
const seen = new Map<string, { sql: string; params: any[] }>();
function timeStatements(db: Database, totals: Map<string, number>) {
  const original = db.query.bind(db);
  (db as any).query = (sql: string) => {
    const st = original(sql);
    const key = sql.replace(/\s+/g, " ").trim().slice(0, 90);
    const wrap = (fn: (...a: any[]) => any) => (...a: any[]) => {
      if (!seen.has(key)) seen.set(key, { sql, params: a });
      const t = performance.now();
      try { return fn(...a); } finally { totals.set(key, (totals.get(key) ?? 0) + performance.now() - t); }
    };
    return new Proxy(st, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, target);
        if ((prop === "all" || prop === "get" || prop === "values") && typeof v === "function") return wrap(v.bind(target));
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
}

async function run(file: string, n: number, dump: string | null, profile: boolean): Promise<void> {
  const readonly = rest.includes("--readonly");
  const db = new Database(file, readonly ? { readonly: true } : undefined);
  db.run("PRAGMA busy_timeout = 10000");
  if (!readonly) db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA cache_size = -64000");
  const totals = new Map<string, number>();
  if (profile) timeStatements(db, totals);
  const { createTaskService } = await import("../server/services/tasks");
  const { boardListBody } = await import("../server/routes/board-list");
  const { boardIdOfRow } = await import("../shared/project-family");
  const { toFeedTask } = await import("../shared/board-feed");
  const svc = createTaskService(db);
  const BIG = flag("--project") || boardIdOfRow({ path: BIG_PATH });
  const body = (projectId: string, doneLimit: number | undefined) =>
    JSON.stringify(boardListBody(svc, { projectId, status: undefined, labels: undefined, archived: false, doneLimit }));
  if (dump) {
    mkdirSync(dump, { recursive: true });
    const projects = [BIG, boardIdOfRow({ path: CHILD_PATH }), boardIdOfRow({ path: "/w/Other/o0" }), boardIdOfRow({ path: "/w/Other/o5" })];
    projects.forEach((id, i) => {
      writeFileSync(join(dump, `project-${i}-capped.json`), body(id, 120));
      writeFileSync(join(dump, `project-${i}-full.json`), body(id, undefined));
    });
    // DONE_FEED_LIMIT of routes/tasks.ts, the cap of the global feed.
    const limit = 120;
    writeFileSync(join(dump, "all-boards.json"), JSON.stringify({ tasks: svc.list({ scope: "all", rootsOnly: true, includeOrphanSubtasks: true, doneLimit: limit }).map(toFeedTask) }));
    console.log(`dumped to ${dump}`);
    return;
  }
  for (let i = 0; i < 10; i++) body(BIG, 120);
  totals.clear();
  const times: number[] = [];
  let bytes = 0;
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    bytes = body(BIG, 120).length;
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const pct = (q: number) => times[Math.min(times.length - 1, Math.ceil(q * times.length) - 1)]!;
  const rows = JSON.parse(body(BIG, 120)).tasks.length;
  console.log(`board list doneLimit=120: rows=${rows} bytes=${bytes} n=${n} p50=${pct(0.5).toFixed(1)} ms p95=${pct(0.95).toFixed(1)} ms mean=${(times.reduce((a, b) => a + b, 0) / n).toFixed(1)} ms`);
  if (profile) {
    const sorted = [...totals].sort((a, b) => b[1] - a[1]).slice(0, 14);
    for (const [k, v] of sorted) {
      console.log(`  ${(v / n).toFixed(2).padStart(7)} ms  ${k}`);
      const q = seen.get(k);
      if (rest.includes("--explain") && q) {
        for (const r of db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as Array<{ detail: string }>) console.log(`             | ${r.detail}`);
      }
    }
  }
}

const [cmd, file, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] ?? "" : null; };
if (cmd === "build" && file) await build(resolve(file));
else if (cmd === "run" && file) await run(resolve(file), Number(flag("--n") ?? 200), flag("--dump"), rest.includes("--profile"));
else { console.error("usage: board-list-latency.ts build|run <db-file> [--n 200] [--dump dir] [--profile]"); process.exit(2); }
