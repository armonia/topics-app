/**
 * The Rust database crate against Bun on the same inputs: every public function,
 * the migrations from an empty file and from every older version of the schema,
 * and a migration cut halfway. Only databases created here.
 *
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   bun test ./native/server-db/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath, TOPICS_APP_KICKOFF_RULES } from "../../shared/board-base";
import { decodeCol } from "../../shared/message-blob";
import * as dbModule from "../../scripts/lib/db/db";
import * as activity from "../../server/db/activity-log";
import * as markers from "../../server/db/compaction-markers";
import * as tree from "../../server/db/message-tree";
import * as notifications from "../../server/db/notification-log";
import * as sessions from "../../server/db/session-context";
import { splitSql } from "../../scripts/lib/db/split-sql";
import { resolveDataDir } from "../../scripts/lib/state/data-dir";
import { startDriver } from "./driver";

const REPO = join(import.meta.dir, "../..");
const MIGRATIONS = join(REPO, "server/db/migrations");
const versionOf = (f: string) => parseInt(f, 10);
const FILES = readdirSync(MIGRATIONS)
  .filter((f) => /^\d+-.+\.sql$/.test(f))
  .sort((a, b) => versionOf(a) - versionOf(b) || (a < b ? -1 : a > b ? 1 : 0));

const root = mkdtempSync(join(tmpdir(), "db-parity-"));
const STARTED = Date.now();
const savedDataDir = process.env.DATA_DIR;
let driver: ReturnType<typeof startDriver>;

beforeAll(() => {
  driver = startDriver();
});
afterAll(() => {
  driver?.stop();
  dbModule.closeDatabase();
  if (savedDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedDataDir;
  rmSync(root, { recursive: true, force: true });
});

let folders = 0;
const folder = (name: string) => {
  const dir = join(root, `${name}-${++folders}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Runs `f` without the chatter of the Bun modules. */
function quietly<T>(f: () => T): T {
  const spies = (["log", "warn", "error"] as const).map((k) => spyOn(console, k).mockImplementation(() => {}));
  try {
    return f();
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

/** A base folder for `runMigrations` holding these migrations. */
function baseWith(files: Record<string, string>): { base: string; dir: string } {
  const base = folder("base");
  const dir = join(base, "server/db/migrations");
  mkdirSync(dir, { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return { base, dir };
}

/**
 * Values that are born at run time (`datetime('now')`, `randomblob`): seeds are
 * all dated 2020, so anything near the start of this run was made by a migration.
 */
function stable(cell: string): string {
  return cell
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?/g, (t) => (Math.abs(Date.parse(t.replace(" ", "T").replace(/Z?$/, "Z")) - STARTED) < 86_400_000 ? "<now>" : t))
    .replace(/\b\d{10}(\d{3})?(\.0)?\b/g, (n) => (Math.abs(Number(n) * (parseInt(n, 10) < 1e11 ? 1000 : 1) - STARTED) < 86_400_000 ? "<now>" : n))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/gi, "<random>");
}

const names = (db: Database, sql: string) => (db.query(sql).all() as { name: string }[]).map((r) => r.name);

/** Everything a database file holds: settings, schema, and every row with its storage class. */
function dump(path: string) {
  const db = new Database(path);
  try {
    const pragma = (p: string) => Object.values(db.query(`PRAGMA ${p}`).get() as object)[0];
    const rows: Record<string, string[]> = {};
    for (const table of names(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")) {
      const columns = names(db, `PRAGMA table_info("${table}")`).map((c) => `quote("${c}")`);
      const rowid = /WITHOUT\s+ROWID/i.test((db.query("SELECT sql FROM sqlite_master WHERE name = ?").get(table) as { sql: string }).sql ?? "") ? [] : ["rowid"];
      rows[table] = (db.query(`SELECT ${[...rowid, ...columns].join(" || '|' || ")} AS r FROM "${table}"`).all() as { r: string }[])
        .map((r) => stable(String(r.r)))
        .sort();
    }
    return {
      pragmas: ["user_version", "auto_vacuum", "page_size", "encoding", "journal_mode"].map(pragma),
      schema: db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
      rows,
    };
  } finally {
    db.close();
  }
}

function bunMigrate(path: string, base: string, extraPages?: number): string | null {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA synchronous = OFF");
    if (extraPages !== undefined) {
      const { page_count } = db.query("PRAGMA page_count").get() as { page_count: number };
      db.run(`PRAGMA max_page_count = ${page_count + extraPages}`);
    }
    quietly(() => dbModule.runMigrations(db, base));
    return null;
  } catch (e) {
    return (e as Error).message;
  } finally {
    db.close();
  }
}

async function rustMigrate(path: string, dir: string | null, extraPages?: number): Promise<string | null> {
  return (await driver.ask({ op: "migrate", db: path, dir, fast: true, extraPages })).error ?? null;
}

/** Both runners on copies of `start` (or on nothing): same error, same file. */
async function both(start: string | null, base = REPO, dir: string | null = join(base, "server/db/migrations")) {
  const at = folder("run");
  const bun = join(at, "bun.db");
  const rust = join(at, "rust.db");
  if (start) for (const to of [bun, rust]) copyFileSync(start, to);
  const bunError = bunMigrate(bun, base);
  const rustError = await rustMigrate(rust, dir);
  expect(rustError).toBe(bunError);
  const result = dump(rust);
  expect(result).toEqual(dump(bun));
  rmSync(at, { recursive: true });
  return { error: bunError, result };
}

// ── Seeds ───────────────────────────────────────────────────────────────────

const q = (s: string) => `"${s}"`;

/** Inserts three rows into every table that is new, and fills the columns that are. */
function seed(db: Database, known: Map<string, Set<string>>, unfilled: Set<string>, skip: string[]) {
  const tables = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'").all() as { name: string; sql: string }[];
  for (const { name, sql } of tables) {
    if (skip.includes(name)) continue;
    const columns = (db.query(`PRAGMA table_info(${q(name)})`).all() as { name: string; type: string; pk: number }[]);
    const seen = known.get(name);
    const fresh = columns.filter((c) => !seen?.has(c.name));
    known.set(name, new Set(columns.map((c) => c.name)));
    if (fresh.length === 0) continue;
    const allowed = new Map<string, string[]>();
    for (const m of sql.matchAll(/(\w+)\s+IN\s*\(([^()]*)\)/gi)) allowed.set(m[1]!, m[2]!.split(",").map((v) => v.trim()));
    for (const m of sql.matchAll(/(\w+)\s*=\s*('\w+')/g)) allowed.set(m[1]!, [m[2]!]);
    const references = new Set((db.query(`PRAGMA foreign_key_list(${q(name)})`).all() as { from: string }[]).map((f) => f.from));
    const literal = (c: { name: string; type: string }, i: number): string => {
      // `plan_sources` takes exactly one of its two owners.
      if (name === "plan_sources" && c.name === "milestone_id") return "NULL";
      const values = allowed.get(c.name);
      if (values) return values[(i - 1) % values.length]!;
      const number = /INT|REAL|NUM/i.test(c.type);
      if (references.has(c.name)) return number ? `${i}` : `'r${i}'`;
      if (/(_at|At|timestamp|_date|_until|_since)$/.test(c.name)) return number ? `${1577836800000 + i}` : `'2020-01-0${i}T00:00:00.000Z'`;
      if (number) return /REAL/i.test(c.type) ? `${i}.5` : /^(id|sort_order)$/.test(c.name) ? `${i}` : `${i - 1}`;
      if (/^id$|_id$|Id$/.test(c.name)) return `'r${i}'`;
      if (c.name === "session_key") return `'s${i}'`;
      if (/json|tool_calls|blocks|metadata|attachments/.test(c.name)) return "'[]'";
      return `'${c.name}-${i}'`;
    };
    for (const i of [1, 2, 3]) {
      const insert = () => db.run(`INSERT OR IGNORE INTO ${q(name)} (${columns.map((c) => q(c.name)).join(",")}) VALUES (${columns.map((c) => literal(c, i)).join(",")})`);
      try {
        if (!seen) insert();
        // The third row keeps the defaults and NULLs of the new columns.
        else if (i < 3) for (const c of fresh) db.run(`UPDATE OR IGNORE ${q(name)} SET ${q(c.name)} = ${literal(c, i)} WHERE rowid = (SELECT rowid FROM ${q(name)} ORDER BY rowid LIMIT 1 OFFSET ${i - 1})`);
      } catch {
        // A constraint this generator cannot satisfy: reported below if the table stays empty.
      }
    }
    if ((db.query(`SELECT COUNT(*) AS n FROM ${q(name)}`).get() as { n: number }).n === 0) unfilled.add(name);
    else unfilled.delete(name);
  }
}

const zstd = (s: string) => Bun.zstdCompressSync(Buffer.from(s), { level: 3 });

/** Rows that the steps written in code act on, placed right before their migration. */
const BEFORE: Record<string, (db: Database) => void> = {
  "20261026220625-reprice-tool-costs-truncate.sql": (db) => {
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, costCents: 1 }));
    const odd = JSON.stringify([{ b: 'é "\\\n\u0001\u{1F600}', 10: 1.5e-7, 2: 1e21, costCents: 7, n: -0, f: 100.0 }, { costCents: 3.9 }, { costCents: "5" }, null, 4]).replace('"b":"', '"b":"\\ud800');
    const insert = db.prepare("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, cost_cents, cost_cents_before_reprice, tool_calls, blocks) VALUES (?, 'reprice', 'assistant', '', '2020-01-01', ?, ?, 9, ?, ?)");
    const blocks = JSON.stringify([...six.map((t) => ({ type: "tool", toolCall: t })), { type: "text", text: "x".repeat(600) }]);
    const cases: Array<[number, unknown, unknown]> = [
      [4, JSON.stringify(six), zstd(blocks)],
      [4, zstd(JSON.stringify(six)), blocks],
      [2, odd, zstd(odd)],
      [100, JSON.stringify(six), null],
      [3, '[{"costCents":9},]', new Uint8Array([1, 2, 3, 4])],
      [3, '{"costCents":9}', '"costCents" [1]'],
      [5, "[ { \"costCents\" : 9 , \"a\" : 1, \"a\": 2 } ]", null],
    ];
    cases.forEach(([cost, toolCalls, block], i) => insert.run(`reprice-${i}`, i, cost, toolCalls as string, block as string));
  },
  "20261119214119-node-devices-by-traces.sql": (db) => {
    const columns = db.query("PRAGMA table_info(devices)").all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];
    const required = columns.filter((c) => c.name !== "id" && c.name !== "name" && c.notnull && c.dflt_value === null);
    for (const id of ["bare", "pushed", "author", "gone"]) {
      db.run(`INSERT INTO devices (id, name, ${required.map((c) => c.name).join(", ")}) VALUES ('${id}', 'n-${id}', ${required.map((c) => (/INT/.test(c.type) ? "1" : `'${c.name}-${id}'`)).join(", ")})`);
    }
    db.run("UPDATE devices SET revoked_at = 1 WHERE id = 'gone'");
    db.run("UPDATE push_subscriptions SET auth_device_id = 'pushed' WHERE rowid = 1");
    db.run("UPDATE messages SET author_device_id = 'author' WHERE rowid = 1");
  },
  "20261221180945-board-kickoff-rules.sql": (db) => {
    const path = "/srv/code/topics-app/";
    db.run("UPDATE projects SET slug = 'topics-app', path = ? WHERE rowid = 1", [path]);
    db.run("INSERT INTO board_aliases (old_id, new_id, created_at) VALUES ('old-board', ?, '2020')", [projectIdForPath(path)]);
  },
  "20261223074137-topic-name-source.sql": (db) => {
    const columns = db.query("PRAGMA table_info(topics)").all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];
    const required = columns.filter((c) => c.notnull && c.dflt_value === null && !["id", "name", "session_key"].includes(c.name));
    const cases: Array<[string, string]> = [
      ["Fix the login page now", "fix the   login page NOW please, it is broken"],
      ["Look at this pull request…", "> quoted line\n> another\n\nlook at https://example.com/x this pull request today"],
      ["Perché non va l\u2019avvio", "[Context files]\na.ts\n[/Context files]\n[Attached file: b.png]\nperche\u0301 non va l'avvio del server"],
      ["Un titolo scritto a mano", "Un titolo scritto a mano\nand then a longer text under it"],
      ["My own name", "something else entirely was asked here"],
      ["\u{1F600}abc defghijklmnopqrstuvwxyzabcdefghi…", "\u{1F600}abc defghijklmnopqrstuvwxyzabcdefghijklmnop qr"],
      ["Quote with a return", "> a\r\nquote with a return"],
    ];
    cases.forEach(([name, content], i) => {
      db.run(`INSERT INTO topics (id, name, session_key${required.map((c) => `, ${c.name}`).join("")}) VALUES (?, ?, ?${required.map((c) => (/INT/.test(c.type) ? ", 1" : `, '${c.name}'`)).join("")})`, [`named-${i}`, name, `named-${i}`]);
      db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'user', ?, '2020-01-01', 0)", [`named-m-${i}`, `named-${i}`, content]);
    });
  },
  "20261228120000-sidebar-folders.sql": (db) => {
    const box = folder("container-box");
    writeFileSync(join(box, "README.md"), "# box\n");
    const columns = db.query("PRAGMA table_info(projects)").all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];
    const given = ["id", "name", "slug", "path", "parent_id", "updated_at", "archived"];
    const required = columns.filter((c) => c.notnull && c.dflt_value === null && !given.includes(c.name));
    for (const [id, path, parent] of [["box", box, null], ["box-kid", "/srv/nowhere/kid", "box"]] as const) {
      db.run(`INSERT INTO projects (id, name, slug, path, parent_id, updated_at, archived${required.map((c) => `, ${c.name}`).join("")}) VALUES (?, ?, ?, ?, ?, '2020-01-02T00:00:00.000Z', 0${required.map((c) => (/INT/.test(c.type) ? ", 1" : `, '${c.name}'`)).join("")})`, [id, `n-${id}`, id, path, parent]);
    }
    const win = `project:${encodeURIComponent(box)}`;
    const ui = (key: string, value: unknown) =>
      db.run("INSERT OR REPLACE INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, 1, '2020-01-01')", [key, JSON.stringify(value)]);
    ui("sidebar-state", { pinnedItems: [`project:${box}`, "keep"], pinnedLayout: [{ keys: [`project:${box}`, "keep"], widths: [0.25, 0.75] }] });
    ui("pane-store-v2", {
      panes: { [win]: { id: win, type: "project", title: "a \ud83d cut title" }, keep: { id: "keep" } },
      groups: { "group:default": { id: "group:default", paneIds: ["keep"] }, "group:box": { id: "group:box", paneIds: [win] } },
      groupOrder: ["group:default", "group:box"],
      closedStack: [{ id: win, closedAt: 1 }, { id: "keep", closedAt: 2 }],
      focusedPaneId: win,
      tombstones: { older: 5 },
    });
  },
};

// ── Migrations ──────────────────────────────────────────────────────────────

/** One database per older version, each with rows: `snapshots[k]` has the first k migrations. */
const snapshots: string[] = [];

describe("migrations, Bun against Rust", () => {
  beforeAll(() => {
    const { base, dir } = baseWith({});
    const db = new Database(join(folder("chain"), "chain.db"));
    const known = new Map<string, Set<string>>();
    const unfilled = new Set<string>();
    FILES.forEach((file, i) => {
      copyFileSync(join(MIGRATIONS, file), join(dir, file));
      db.run("PRAGMA foreign_keys = ON");
      db.run("PRAGMA synchronous = OFF");
      quietly(() => dbModule.runMigrations(db, base));
      db.run("PRAGMA foreign_keys = OFF");
      // Until 005 adds `parent_id`, a partial run over a database with messages
      // dies in the parent backfill: no real upgrade stops there.
      seed(db, known, unfilled, i < 4 ? ["messages"] : []);
      BEFORE[FILES[i + 1] ?? ""]?.(db);
      const at = join(root, `v${i + 1}.db`);
      db.run("VACUUM INTO ?", [at]);
      snapshots[i + 1] = at;
    });
    db.close();
    expect([...unfilled], "tables the seeds could not fill").toEqual([]);
  }, 600_000);

  test("from an empty file, from disk and from the embedded manifest", async () => {
    const disk = await both(null);
    expect(disk.error).toBeNull();
    expect((await both(null, REPO, null)).result).toEqual(disk.result);
    expect(disk.result.rows.schema_migrations!.length).toBe(FILES.length);
  }, 120_000);

  test("from every older version, with rows", async () => {
    const failed: string[] = [];
    for (let k = 1; k <= FILES.length; k++) {
      const { error } = await both(snapshots[k]!).catch((e) => {
        throw new Error(`from ${FILES[k - 1]}: ${e.message}`);
      });
      if (error) failed.push(`${FILES[k - 1]}: ${error}`);
    }
    expect(failed).toEqual([]);
  }, 1_800_000);

  test("the steps written in code did change rows", async () => {
    const folders = await both(snapshots[FILES.indexOf("20261228120000-sidebar-folders.sql")]!);
    expect(folders.result.rows.sidebar_folders!.length).toBe(1);
    expect(folders.result.rows.sidebar_folder_items!.length).toBe(1);
    const before = (name: string) => snapshots[FILES.indexOf(name)]!;
    const repriced = await both(before("20261026220625-reprice-tool-costs-truncate.sql"));
    expect(repriced.result.rows.messages).not.toEqual(dump(before("20261026220625-reprice-tool-costs-truncate.sql")).rows.messages);
    const narrowed = await both(before("20261119214119-node-devices-by-traces.sql"));
    expect(narrowed.result.rows.node_devices!.join("\n")).toContain("'bare'");
    const kickoff = await both(before("20261221180945-board-kickoff-rules.sql"));
    expect(kickoff.result.rows.board_settings!.join("\n")).toContain("PRE-DELIVERY GATES");
    const named = await both(before("20261223074137-topic-name-source.sql"));
    expect(named.result.rows.topics!.join("\n")).toContain("'auto'");
  }, 120_000);

  test("the board id of other shapes of path", async () => {
    const at = snapshots[FILES.indexOf("20261221180945-board-kickoff-rules.sql")]!;
    for (const path of ["C:\\Users\\x\\tòpics 🙂", "/", "plain", "/srv/" + "z".repeat(5000), "\\\\host\\share\\\\"]) {
      const start = join(folder("path"), "start.db");
      copyFileSync(at, start);
      const db = new Database(start);
      db.run("UPDATE projects SET path = ? WHERE slug = 'topics-app'", [path]);
      db.close();
      const { error, result } = await both(start);
      expect(error).toBeNull();
      expect(result.rows.board_settings!.join("\n")).toContain(projectIdForPath(path));
    }
  }, 60_000);

  test("the kickoff rules baked into the crate are the ones of shared/board-base.ts", () => {
    expect(readFileSync(join(import.meta.dir, "src/kickoff_rules.txt"), "utf8")).toBe(TOPICS_APP_KICKOFF_RULES);
  });

  test("a registry keyed by number, with historical stems", async () => {
    for (const k of [1, 7, 12, 56, 88]) {
      const old = join(folder("old"), "old.db");
      copyFileSync(snapshots[k]!, old);
      const db = new Database(old);
      db.run("ALTER TABLE schema_migrations RENAME TO t");
      db.run("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
      db.run("INSERT OR IGNORE INTO schema_migrations SELECT version, CASE WHEN version = 7 THEN 'ui-state' ELSE replace(name, '.sql', '') END, applied_at FROM t ORDER BY version");
      db.run("DROP TABLE t");
      db.close();
      expect((await both(old)).error).toBeNull();
    }
  }, 120_000);

  test("tables with an empty or missing registry are backfilled up to 008", async () => {
    for (const statement of ["DELETE FROM schema_migrations", "DROP TABLE schema_migrations"]) {
      const old = join(folder("untracked"), "old.db");
      copyFileSync(snapshots[8]!, old);
      const db = new Database(old);
      db.run(statement);
      db.run("UPDATE messages SET parent_id = NULL");
      db.close();
      expect((await both(old)).error).toBeNull();
    }
  }, 60_000);

  test("messages older than the tree are chained by sort_order", async () => {
    const old = join(folder("flat"), "old.db");
    copyFileSync(snapshots[4]!, old);
    const db = new Database(old);
    db.run("PRAGMA foreign_keys = OFF");
    for (const i of [3, 1, 2]) db.run(`INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('flat-${i}', 'flat', 'user', '', '2020', ${i})`);
    db.close();
    const { result } = await both(old);
    expect(result.rows.messages!.join("\n")).toMatch(/'flat-3'.*'flat-2'/);
  }, 60_000);

  // A defect of Bun, reproduced: the chaining of old messages runs only after a
  // run that ends well and started without 005, so one failure after 005 loses it.
  test("a failure after 005 loses the parent backfill, in both", async () => {
    const { base, dir } = baseWith({});
    for (const f of FILES.slice(0, 5)) copyFileSync(join(MIGRATIONS, f), join(dir, f));
    writeFileSync(join(dir, "006-broken.sql"), "INSERT INTO nowhere VALUES (1);");
    const old = join(folder("lost"), "old.db");
    copyFileSync(snapshots[4]!, old);
    const db = new Database(old);
    db.run("PRAGMA foreign_keys = OFF");
    for (const i of [1, 2]) db.run(`INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('lost-${i}', 'lost', 'user', '', '2020', ${i})`);
    db.close();
    const at = folder("lost-run");
    const [bun, rust] = [join(at, "bun.db"), join(at, "rust.db")];
    for (const to of [bun, rust]) copyFileSync(old, to);
    expect(await rustMigrate(rust, dir)).toBe(bunMigrate(bun, base));
    rmSync(join(dir, "006-broken.sql"));
    expect(bunMigrate(bun, base)).toBeNull();
    expect(await rustMigrate(rust, dir)).toBeNull();
    expect(dump(rust)).toEqual(dump(bun));
    const check = new Database(rust);
    expect(check.query("SELECT parent_id FROM messages WHERE id = 'lost-2'").get()).toEqual({ parent_id: null });
    check.close();
  }, 60_000);

  test("shared numbers, names that are no migration, a missing folder", async () => {
    const { base, dir } = baseWith({
      "000-base.sql": "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, sort_order INTEGER, parent_id TEXT);",
      "089-zzz.sql": "CREATE TABLE zzz (id TEXT);",
      "089-aaa.sql": "-- only; a comment\nCREATE TABLE aaa (id TEXT);\nSELECT * FROM aaa;",
      "007-self.sql": "INSERT INTO schema_migrations (version, name, applied_at) VALUES (7, 'ui-state', datetime('now'));",
      "090-.sql": "nonsense",
      "notes.txt": "nonsense",
    });
    const { error, result } = await both(null, base, dir);
    expect(error).toBeNull();
    expect(result.rows.schema_migrations!.length).toBe(4);
    // A folder that does not exist falls back to the embedded migrations.
    await both(null, folder("nothing"));
  }, 60_000);
});

// ── A migration cut halfway ─────────────────────────────────────────────────

const BASE_SQL = "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, sort_order INTEGER, parent_id TEXT);\nCREATE TABLE t (n INTEGER PRIMARY KEY);\nINSERT INTO t VALUES (1);";

/** A database with 001 applied, and a folder where `name` is still pending. */
function pending(name: string, sql: string) {
  const { base, dir } = baseWith({ "001-base.sql": BASE_SQL });
  const start = join(folder("start"), "start.db");
  expect(bunMigrate(start, base)).toBeNull();
  writeFileSync(join(dir, name), sql);
  return { base, dir, start };
}

describe("a migration cut halfway leaves the file as it was", () => {
  const cases: Array<[string, string, string]> = [
    ["a statement in the middle fails", "002-x.sql", "ALTER TABLE t ADD COLUMN a TEXT;\nUPDATE t SET a = 'x';\nINSERT INTO nowhere VALUES (1);\nCREATE TABLE later (x);"],
    ["a constraint fails", "002-x.sql", "DELETE FROM t;\nINSERT INTO t VALUES (2);\nINSERT INTO t VALUES (2);"],
    ["the script rolls its own transaction back", "002-x.sql", "DELETE FROM t;\nINSERT OR ROLLBACK INTO t VALUES (2), (2);\nCREATE TABLE later (x);"],
    ["its step in code fails", "20261221180945-board-kickoff-rules.sql", "CREATE TABLE half (x);"],
  ];
  for (const [title, name, sql] of cases) {
    test(title, async () => {
      const { base, dir, start } = pending(name, sql);
      const { error, result } = await both(start, base, dir);
      expect(error).not.toBeNull();
      expect(result).toEqual(dump(start));
    });
  }

  test("the disk fills up while rows are copied", async () => {
    const move = FILES.find((f) => f.endsWith("-topic-prompt-last-column.sql"))!;
    const { base, dir } = baseWith({});
    for (const f of FILES.slice(0, FILES.indexOf(move))) copyFileSync(join(MIGRATIONS, f), join(dir, f));
    const start = join(folder("full"), "start.db");
    expect(bunMigrate(start, base)).toBeNull();
    const db = new Database(start);
    const insert = db.prepare("INSERT INTO topics (id, name, slug, session_key, system_prompt, created_at, updated_at) VALUES (?, 'n', ?, ?, ?, '2020', '2020')");
    db.transaction(() => {
      for (let i = 0; i < 300; i++) insert.run(`t${i}`, `s${i}`, `k${i}`, "p".repeat(10_000));
    })();
    db.close();
    const at = folder("full-run");
    for (const name of ["bun.db", "rust.db"]) copyFileSync(start, join(at, name));
    const bunError = bunMigrate(join(at, "bun.db"), REPO, 100);
    expect(bunError).toMatch(/full/);
    expect(await rustMigrate(join(at, "rust.db"), MIGRATIONS, 100)).toBe(bunError);
    expect(dump(join(at, "rust.db"))).toEqual(dump(start));
    expect(dump(join(at, "bun.db"))).toEqual(dump(start));
  }, 120_000);

  test("the process is killed", async () => {
    const big = "ALTER TABLE t ADD COLUMN a TEXT;\nWITH RECURSIVE c(x) AS (SELECT 2 UNION ALL SELECT x + 1 FROM c WHERE x < 400000) INSERT INTO t (n, a) SELECT x, hex(zeroblob(50)) FROM c;\nCREATE INDEX t_a ON t(a);";
    const { base, dir, start } = pending("002-big.sql", big);
    const finished = join(folder("finished"), "finished.db");
    copyFileSync(start, finished);
    expect(bunMigrate(finished, base)).toBeNull();
    const [before, after] = [dump(start), dump(finished)];
    let cut = 0;
    for (const delay of [0, 20, 80, 200, 400]) {
      const path = join(folder("killed"), "killed.db");
      copyFileSync(start, path);
      let running = () => {};
      const started = new Promise<void>((done) => (running = done));
      const victim = startDriver((line) => line.includes("Running migration 002") && running());
      const answer = victim.ask({ op: "migrate", db: path, dir }).catch(() => "killed");
      await started;
      await Bun.sleep(delay);
      victim.kill();
      await answer;
      const left = dump(path);
      if (left.rows.schema_migrations!.length === 1) {
        cut++;
        expect(left).toEqual(before);
        expect(await rustMigrate(path, dir)).toBeNull();
      }
      expect(dump(path)).toEqual(after);
    }
    expect(cut, "no kill landed inside the migration").toBeGreaterThan(0);
  }, 120_000);
});

// ── The functions ───────────────────────────────────────────────────────────

type Step = [fn: string, args: Record<string, unknown>, now?: number] | { sql: string };
const NOW = Date.parse("2026-03-01T10:00:00.000Z");

/** The TypeScript function of that name, called with the same plain arguments as the driver. */
function inBun(fn: string, a: any, now: number): unknown {
  const db = dbModule.getDatabase();
  switch (fn) {
    case "logActivity": return activity.logActivity(a);
    case "logStreamSoftTimeout": case "logStreamHardTimeout": case "logStreamError": case "logStreamComplete": case "logStreamAborted": case "logStreamRecovered": case "logStopPressed": case "logMachineStop":
      return activity[fn](a);
    case "listActivity": return activity.listActivity(a);
    case "recordNotification": return notifications.recordNotification(a, now);
    case "listNotifications": return notifications.listNotifications(a);
    case "markTargetNotificationsSeen": return notifications.markTargetNotificationsSeen(a.targetKind, a.targetId, now);
    case "markGroupNotificationsSeen": return notifications.markGroupNotificationsSeen(a.groupKey, a.before, now);
    case "updateNotificationByDedupeKey": return notifications.updateNotificationByDedupeKey(a.dedupeKey, a);
    case "unseenSnapshot": return notifications.unseenSnapshot();
    case "insertCompactionMarker": return markers.insertCompactionMarker(db, a);
    case "insertCompactionMarkerIfNew": return markers.insertCompactionMarkerIfNew(db, a);
    case "getCompactionMarkersBySession": return markers.getCompactionMarkersBySession(db, a.sessionKey);
    case "backfillPostTokens": return markers.backfillPostTokens(db, a.sessionKey, a.postTokens ?? NaN);
    case "truncateSessionAfter": return tree.truncateSessionAfter(db, a.sessionKey, a.lastKeptId ?? null);
    case "recordSessionContext": return sessions.recordSessionContext(db, a);
    case "getSessionContext": return sessions.getSessionContext(db, a.sessionKey);
    default: throw new Error(`unknown function ${fn}`);
  }
}

let template = "";

/** Plays the steps on two copies of one database, comparing answers and rows after each. */
async function scenario(steps: Step[]): Promise<unknown[]> {
  if (!template) {
    template = join(folder("template"), "topics.db");
    expect(bunMigrate(template, REPO)).toBeNull();
  }
  const [bunDir, rustDir] = [folder("fn-bun"), folder("fn-rust")];
  for (const dir of [bunDir, rustDir]) copyFileSync(template, join(dir, "topics.db"));
  dbModule.closeDatabase();
  process.env.DATA_DIR = bunDir;
  quietly(() => dbModule.initDatabase(REPO, bunDir));
  expect((await driver.ask({ op: "open", dataDir: rustDir, dir: MIGRATIONS })).error).toBeUndefined();
  await driver.ask({ op: "reset" });

  let ids = 0;
  const uuid = spyOn(crypto, "randomUUID").mockImplementation((() => `id-${++ids}`) as typeof crypto.randomUUID);
  const answers: unknown[] = [];
  try {
    for (const [i, step] of steps.entries()) {
      const where = `step ${i}: ${JSON.stringify(step).slice(0, 200)}`;
      if (!Array.isArray(step)) {
        dbModule.getDatabase().exec(step.sql);
        expect((await driver.ask({ op: "sql", sql: step.sql })).error, where).toBeUndefined();
      } else {
        const [fn, args, now = NOW + i] = step;
        setSystemTime(new Date(now));
        let bun: { ok?: unknown; error?: string };
        try {
          bun = { ok: JSON.parse(JSON.stringify(quietly(() => inBun(fn, args, now)) ?? null)) };
        } catch (e) {
          bun = { error: (e as Error).message };
        }
        const rust = await driver.ask({ op: "call", fn, args, now });
        expect(rust, where).toEqual(bun);
        answers.push(bun.error !== undefined ? { error: bun.error } : bun.ok);
      }
      expect(dump(join(rustDir, "topics.db")).rows, where).toEqual(dump(join(bunDir, "topics.db")).rows);
    }
  } finally {
    setSystemTime();
    uuid.mockRestore();
    dbModule.closeDatabase();
    await driver.ask({ op: "close" });
  }
  return answers;
}

const errorOf = (a: unknown) => (a as { error?: string })?.error;

describe("activity log", () => {
  const ctx = { sessionKey: "s", topicId: "t", durationMs: 12.5, toolCallCount: 0, subAgentParentCount: 2, promptTokens: 1, completionTokens: 2, costCents: 1e21, errorMessage: "boom" };
  const writers = ["logStreamSoftTimeout", "logStreamHardTimeout", "logStreamError", "logStreamComplete", "logStreamAborted", "logStreamRecovered", "logStopPressed"];
  const all: Step[] = [
    ["logActivity", { category: "c", title: "t" }],
    ["logActivity", { category: "c", level: "debug", title: "é 🙂", detail: "d", entityType: "e", entityId: "i", actor: "a", sessionKey: "s", metadata: { z: 1, 2: [1.5, -0, 1e-7, null, true], a: { "10": "\u0001\n\"", "9": {} } } }],
    ...writers.map((fn): Step => [fn, ctx]),
    ...writers.map((fn): Step => [fn, { sessionKey: "bare" }]),
    ["logStreamAborted", { ...ctx, title: "stopped", extra: { durationMs: 9, z: "z" } }],
    ["logStreamSoftTimeout", { sessionKey: "s", extra: { "7": 1, toolCallCount: null } }],
    ["logMachineStop", { sessionKey: "s", topicId: "t", cause: "sleep", messageId: "m" }],
  ];

  test("every writer, then the filters", async () => {
    await scenario([
      ...all,
      ["listActivity", {}],
      ["listActivity", { level: "error", category: "stream", sessionKey: "s", since: "2026-01-01", limit: 2 }],
      ["listActivity", { category: "", sessionKey: "", since: "", limit: 0 }],
      ["listActivity", { limit: 5000 }],
      ["listActivity", { limit: 1.5 }],
    ]);
  }, 60_000);

  test("retention keeps the newest ten thousand", async () => {
    await scenario([
      { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10002) INSERT INTO activity_log (id, timestamp, category, title) SELECT 'old-' || x, printf('2000-%09d', x), 'c', 't' FROM c" },
      ["logActivity", { category: "c", title: "new" }],
    ]);
  }, 60_000);

  test("without the table, writers and reader swallow the error", async () => {
    const answers = await scenario([{ sql: "DROP TABLE activity_log" }, ...all, ["listActivity", {}]]);
    expect(answers.at(-1)).toEqual([]);
  }, 60_000);

  test("retention that cannot delete is swallowed", async () => {
    await scenario([
      { sql: "CREATE TRIGGER no_delete BEFORE DELETE ON activity_log BEGIN SELECT RAISE(ABORT, 'no'); END" },
      { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10001) INSERT INTO activity_log (id, timestamp, category, title) SELECT 'old-' || x, x, 'c', 't' FROM c" },
      ["logActivity", { category: "c", title: "new" }],
    ]);
  }, 60_000);
});

describe("notification log", () => {
  const input = { kind: "task-review", title: "T", dedupeKey: "k", targetKind: "task", targetId: "1" };

  test("record, dedupe, list, seen, update", async () => {
    const a = await scenario([
      ["recordNotification", input, NOW],
      ["recordNotification", input, NOW + 9_999],
      ["recordNotification", input, NOW + 10_001],
      ["recordNotification", { kind: "nonsense", title: "", body: "b", dedupeKey: "k2", targetKind: "topic", targetId: "", source: "push", seen: true }, NOW + 1],
      ["recordNotification", { kind: "system", title: "x", dedupeKey: "k3", groupKey: "", source: "mail" }, NOW + 2],
      ["recordNotification", { kind: "system", title: "y", dedupeKey: "k4", groupKey: "g" }, NOW + 3],
      ["recordNotification", { kind: "session", title: "z", dedupeKey: "k5", targetKind: "topic", targetId: "9" }, NOW + 4],
      ["unseenSnapshot", {}],
      ["listNotifications", {}],
      ["listNotifications", { limit: 2, before: new Date(NOW + 4).toISOString() }],
      ["listNotifications", { limit: 0, before: "" }],
      ["listNotifications", { limit: 999 }],
      ["listNotifications", { limit: 1.5 }],
      ["updateNotificationByDedupeKey", { dedupeKey: "k", title: "new", body: "b" }],
      ["updateNotificationByDedupeKey", { dedupeKey: "k", title: "newer" }],
      ["updateNotificationByDedupeKey", { dedupeKey: "none", title: "new" }],
      ["markTargetNotificationsSeen", { targetKind: "task", targetId: "1" }],
      ["markTargetNotificationsSeen", { targetKind: "task", targetId: "" }],
      ["markGroupNotificationsSeen", { groupKey: "g", before: new Date(NOW).toISOString() }],
      ["markGroupNotificationsSeen", { groupKey: "g" }],
      ["markGroupNotificationsSeen", { groupKey: "topic:9", before: "" }],
      ["markGroupNotificationsSeen", { groupKey: "" }],
      ["unseenSnapshot", {}],
    ]);
    expect(a[1]).toBeNull();
    expect(a[2]).not.toBeNull();
  }, 60_000);

  test("retention: thirty days and five hundred rows", async () => {
    await scenario([
      { sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 505) INSERT INTO notification_log (id, created_at, kind, title, body, source, dedupe_key) SELECT 'n' || x, printf('2026-02-28T%09d', x), 'other', 't', '', 'banner', x FROM c" },
      { sql: "INSERT INTO notification_log (id, created_at, kind, title, body, source, dedupe_key) VALUES ('ancient', '2025-01-01', 'other', 't', '', 'banner', 'a')" },
      ["recordNotification", input],
    ]);
  }, 60_000);

  test("errors are swallowed: an impossible date, a refused delete, no table", async () => {
    await scenario([["recordNotification", input, 8.7e15]]);
    await scenario([
      { sql: "INSERT INTO notification_log (id, created_at, kind, title, body, source, dedupe_key) VALUES ('ancient', '2025-01-01', 'other', 't', '', 'banner', 'a')" },
      { sql: "CREATE TRIGGER no_delete BEFORE DELETE ON notification_log BEGIN SELECT RAISE(ABORT, 'no'); END" },
      ["recordNotification", input],
    ]);
    const a = await scenario([
      { sql: "DROP TABLE notification_log" },
      ["recordNotification", input],
      ["listNotifications", {}],
      ["markTargetNotificationsSeen", { targetKind: "task", targetId: "1" }],
      ["markGroupNotificationsSeen", { groupKey: "g" }],
      ["updateNotificationByDedupeKey", { dedupeKey: "k", title: "new" }],
      ["unseenSnapshot", {}],
    ]);
    expect(a).toEqual([null, [], 0, 0, false, { unseen: 0, unseenKeys: [] }]);
  }, 60_000);
});

const TOPIC = { sql: "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 's', 's', '2020', '2020')" };

describe("compaction markers", () => {
  const at = (after: string | null, marker: Record<string, unknown>) => ({ sessionKey: "s", topicId: "t", afterMessageId: after, marker });

  test("insert, merge on the same anchor, read, backfill", async () => {
    await scenario([
      TOPIC,
      ["getCompactionMarkersBySession", { sessionKey: "s" }],
      ["backfillPostTokens", { sessionKey: "s", postTokens: 1 }],
      ["insertCompactionMarker", at(null, { trigger: "weird" })],
      ["insertCompactionMarkerIfNew", at(null, { trigger: "auto", preTokens: 100 })],
      ["insertCompactionMarkerIfNew", at(null, { trigger: "auto", preTokens: 200, postTokens: 50 })],
      ["insertCompactionMarkerIfNew", at(null, { trigger: "auto" })],
      ["insertCompactionMarkerIfNew", at("m", { trigger: "manual", preTokens: 10.5 })],
      ["backfillPostTokens", { sessionKey: "s", postTokens: 11 }],
      ["backfillPostTokens", { sessionKey: "s", postTokens: -1 }],
      ["backfillPostTokens", { sessionKey: "s" }],
      ["backfillPostTokens", { sessionKey: "s", postTokens: 4 }],
      ["insertCompactionMarker", { sessionKey: "s", marker: { trigger: "auto" } }],
      ["backfillPostTokens", { sessionKey: "s", postTokens: 4 }],
      ["getCompactionMarkersBySession", { sessionKey: "s" }],
    ]);
  }, 60_000);

  test("errors reach the caller", async () => {
    const marker = { trigger: "auto" };
    const a = await scenario([
      { sql: "DROP TABLE compaction_markers" },
      ["insertCompactionMarker", { sessionKey: "s", marker }],
      ["insertCompactionMarkerIfNew", { sessionKey: "s", marker }],
      ["getCompactionMarkersBySession", { sessionKey: "s" }],
      ["backfillPostTokens", { sessionKey: "s", postTokens: 1 }],
    ]);
    for (const answer of a) expect(errorOf(answer)).toContain("no such table");
  }, 60_000);
});

describe("message tree", () => {
  const message = (id: string, parent: string | null, order: number) => ({
    sql: `INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id) VALUES ('${id}', 's', 'user', '', '2020', ${order}, ${parent ? `'${parent}'` : "NULL"})`,
  });
  const branch = (parent: string) => ({ sql: `INSERT OR IGNORE INTO active_branches (session_key, parent_id, active_branch_index) VALUES ('s', '${parent}', 0)` });
  const build: Step[] = [
    TOPIC,
    message("a", null, 1), message("b", "a", 2), message("c", "b", 3), message("d", "b", 4), message("e", "d", 5), message("f", "a", 6),
    branch("__root__"), branch("a"), branch("b"), branch("d"),
    ["insertCompactionMarker", { sessionKey: "s", afterMessageId: "d", marker: { trigger: "auto" } }],
    ["insertCompactionMarker", { sessionKey: "s", afterMessageId: null, marker: { trigger: "auto" } }],
    ["insertCompactionMarker", { sessionKey: "s", afterMessageId: "f", marker: { trigger: "auto" } }],
  ];

  test("cut in the middle, again, at a missing id, then everything", async () => {
    await scenario([...build,
      ["truncateSessionAfter", { sessionKey: "s", lastKeptId: "b" }],
      ["truncateSessionAfter", { sessionKey: "s", lastKeptId: "b" }],
      ["truncateSessionAfter", { sessionKey: "s", lastKeptId: "zzz" }],
      ["truncateSessionAfter", { sessionKey: "other" }],
      ["truncateSessionAfter", { sessionKey: "s" }],
    ]);
  }, 60_000);

  test("a failure halfway rolls the cut back", async () => {
    const a = await scenario([...build,
      { sql: "CREATE TRIGGER no_delete BEFORE DELETE ON compaction_markers BEGIN SELECT RAISE(ABORT, 'no markers'); END" },
      ["truncateSessionAfter", { sessionKey: "s", lastKeptId: "a" }],
    ]);
    expect(errorOf(a.at(-1))).toBe("no markers");
  }, 60_000);
});

describe("session context", () => {
  test("record, overwrite, refuse, read", async () => {
    await scenario([
      TOPIC,
      ["getSessionContext", { sessionKey: "s" }],
      ["recordSessionContext", { sessionKey: "s", usedTokens: 10.5, windowTokens: 200000 }],
      ["recordSessionContext", { sessionKey: "s", usedTokens: 11.4, windowTokens: 2.5, estimated: true, model: "m" }],
      ["getSessionContext", { sessionKey: "s" }],
      ["recordSessionContext", { sessionKey: "s", usedTokens: 0, windowTokens: 1 }],
      ["recordSessionContext", { sessionKey: "s", usedTokens: -5, windowTokens: 1 }],
      ["recordSessionContext", { sessionKey: "no-topic", usedTokens: 5, windowTokens: 1 }],
      { sql: "UPDATE session_context SET used_tokens = 'x', window_tokens = ' 0x10 ', estimated = '1'" },
      ["getSessionContext", { sessionKey: "s" }],
    ]);
  }, 60_000);

  test("errors: the write is swallowed, the read is not", async () => {
    const a = await scenario([
      { sql: "DROP TABLE session_context" },
      ["recordSessionContext", { sessionKey: "s", usedTokens: 5, windowTokens: 1 }],
      ["getSessionContext", { sessionKey: "s" }],
    ]);
    expect(a[0]).toBeNull();
    expect(errorOf(a[1])).toContain("no such table");
  }, 60_000);
});

describe("pure functions", () => {
  test("splitSql on every migration and on broken scripts", async () => {
    const scripts = [
      ...FILES.map((f) => readFileSync(join(MIGRATIONS, f), "utf8")),
      "", ";;;", "SELECT 'open", "/* open; SELECT 1;", "SELECT [a;b] , `c;d`; -- x", "\ufeff SELECT 1;\u00a0SELECT 2\u2028;",
      "create temp trigger g begin select 1; end; select 2;", "CREATE TRIGGER g BEGIN SELECT case when 1 then 2 end; END ; x", "SELECT 'è🙂';-1;/",
    ];
    for (const script of scripts) expect((await driver.ask({ op: "splitSql", script })).ok).toEqual(splitSql(script));
  });

  test("decodeCol", async () => {
    for (const value of [null, "plain", "", 7, 1.5, [...zstd("compressed è".repeat(100))]]) {
      const bun = decodeCol(Array.isArray(value) ? new Uint8Array(value) : value);
      expect((await driver.ask({ op: "decodeCol", value })).ok).toBe(bun);
    }
    expect(() => decodeCol(new Uint8Array([1, 2, 3]))).toThrow();
    expect((await driver.ask({ op: "decodeCol", value: [1, 2, 3] })).error).toBeString();
  });

  test("databaseFilePath and resolveDataDir", async () => {
    const dataDir = folder("paths");
    for (const retired of [false, true]) {
      dbModule.selectRetiredDatabaseFile(retired);
      expect((await driver.ask({ op: "databaseFilePath", dataDir, retired })).ok).toBe(dbModule.databaseFilePath(dataDir));
    }
    dbModule.selectRetiredDatabaseFile(false);
    for (const env of [undefined, "", join(dataDir, "set")]) {
      expect((await driver.ask({ op: "resolveDataDir", stateDir: dataDir, env })).ok).toBe(resolveDataDir(dataDir, { DATA_DIR: env }));
    }
  });
});

describe("the handle", () => {
  const PRAGMAS = ["journal_mode", "auto_vacuum", "foreign_keys", "synchronous", "cache_size", "busy_timeout", "recursive_triggers", "query_only"];
  const bunPragmas = () => Object.fromEntries(PRAGMAS
    .map((p) => [p, Object.values(dbModule.getDatabase().query(`PRAGMA ${p}`).get() as object)[0]]));
  const message = (f: () => unknown) => {
    try {
      f();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  test("open, fence, planner statistics, owed writes, close", async () => {
    const [bunDir, rustDir] = [folder("open-bun"), folder("open-rust")];
    dbModule.closeDatabase();
    process.env.DATA_DIR = bunDir;
    quietly(() => dbModule.initDatabase(REPO, bunDir));
    const open = async () => (await driver.ask({ op: "open", dataDir: rustDir, dir: MIGRATIONS, fenced: true })).ok as { isNew: boolean; path: string; pragmas: object };
    const opened = await open();
    expect(opened.isNew).toBe(true);
    expect(opened.path).toBe(join(rustDir, "topics.db"));
    expect(opened.pragmas).toEqual(bunPragmas());

    // The fence read at boot reaches the handle only when applied.
    expect(opened.pragmas).toHaveProperty("query_only", 0);
    dbModule.setDatabaseReadOnly(true);
    expect((await driver.ask({ op: "applyFencedReadOnly" })).ok).toEqual(bunPragmas());

    for (const sql of ["INSERT INTO ui_state (key, value) VALUES ('k', 'v')", "SELECT * FROM nowhere"]) {
      const write = () => dbModule.getDatabase().run(sql);
      let fenced = false;
      try {
        write();
      } catch (e) {
        fenced = dbModule.isFencedWriteError(e);
      }
      const raised = message(() => dbModule.bestEffortWrite(write));
      expect((await driver.ask({ op: "fencedWrite", sql })).ok).toEqual({ fenced, raised });
    }
    dbModule.setDatabaseReadOnly(false);
    expect((await driver.ask({ op: "setReadOnly", on: false })).ok).toEqual(bunPragmas());

    const seedTasks = "INSERT INTO tasks (id, project_id, text, created_at, updated_at) VALUES ('a', 'p', 't', '2020', '2020'), ('b', 'p', 't', '2020', '2020')";
    dbModule.getDatabase().run(seedTasks);
    await driver.ask({ op: "sql", sql: seedTasks });
    dbModule.refreshPlannerStats(dbModule.getDatabase());
    expect((await driver.ask({ op: "refreshPlannerStats" })).error).toBeUndefined();
    const same = () => expect(dump(join(rustDir, "topics.db"))).toEqual(dump(join(bunDir, "topics.db")));

    const owed = ["INSERT INTO nowhere VALUES (1)", "INSERT INTO ui_state (key, value) VALUES ('owed', 'v')"];
    for (const sql of owed) dbModule.onBeforeDatabaseClose(() => void dbModule.getDatabase().run(sql));
    const unregistered = "INSERT INTO ui_state (key, value) VALUES ('never', 'v')";
    dbModule.onBeforeDatabaseClose(() => void dbModule.getDatabase().run(unregistered))();
    quietly(() => dbModule.closeDatabase());
    expect((await driver.ask({ op: "close", owed, unregistered })).error).toBeUndefined();
    same();

    // A second open finds the file and applies nothing.
    expect((await open()).isNew).toBe(false);
    // Statistics with no `tasks` table.
    quietly(() => dbModule.initDatabase(REPO, bunDir));
    dbModule.getDatabase().run("PRAGMA foreign_keys = OFF");
    dbModule.getDatabase().run("DROP TABLE tasks");
    await driver.ask({ op: "sql", sql: "PRAGMA foreign_keys = OFF; DROP TABLE tasks" });
    expect((await driver.ask({ op: "refreshPlannerStats" })).error).toBe(message(() => dbModule.refreshPlannerStats(dbModule.getDatabase()))!);
    await driver.ask({ op: "close" });
    dbModule.closeDatabase();
  }, 120_000);

  test("a file that is no database, a data folder that is a file", async () => {
    const dir = folder("corrupt");
    writeFileSync(join(dir, "topics.db"), "not a database".repeat(100));
    dbModule.closeDatabase();
    process.env.DATA_DIR = dir;
    const bun = message(() => quietly(() => dbModule.initDatabase(REPO, dir)));
    expect((await driver.ask({ op: "open", dataDir: dir, dir: MIGRATIONS })).error).toBe(bun!);
    const file = join(dir, "file");
    writeFileSync(file, "");
    process.env.DATA_DIR = file;
    expect(() => dbModule.initDatabase(REPO, file)).toThrow();
    expect((await driver.ask({ op: "open", dataDir: file, dir: MIGRATIONS })).error).toBeString();
    expect(existsSync(join(file, "topics.db"))).toBe(false);
  });
});
