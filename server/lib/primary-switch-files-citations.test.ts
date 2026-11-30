/**
 * @covers MACHINE-24
 *
 * Dry run of `citedMediaRelativePaths` over a synthetic DB that carries every
 * form a chat, a task or a view cites a `media/` file in, measured on a real
 * DB (card 6fedb863): a `MEDIA:` line, a bare absolute path (plain and with
 * `~`), `/media/<rel>`, `/api/media?path=<abs>` (plain and `%2F`-encoded),
 * `file://<abs>`, `tasks.preview_image`, `task_comments.media`, and the same
 * forms once more inside the zstd blobs of `messages.blocks`,
 * `messages.tool_calls` and `message_tool_outputs.body`.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCol } from "../../shared/message-blob";
import { MEDIA_RECENT_DAYS, citedMediaRelativePaths, workingSetMediaRelativePaths } from "./primary-switch-files";

/** `encodeCol` on a non-null string is never null/undefined: this just says so to the binder's types. */
const compress = (s: string): string | Uint8Array => encodeCol(s) as string | Uint8Array;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "primary-media-cite-"));
  const home = join(root, "home");
  const mediaDir = join(home, ".topics", "media");
  mkdirSync(mediaDir, { recursive: true });
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT, blocks BLOB, tool_calls BLOB);
    CREATE TABLE message_tool_outputs (message_id TEXT PRIMARY KEY, body BLOB);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, text TEXT, description TEXT, preview_image TEXT);
    CREATE TABLE task_comments (id TEXT PRIMARY KEY, task_id TEXT, content TEXT, media TEXT);`);
  const put = (rel: string, mtimeMs?: number) => {
    const p = join(mediaDir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "x");
    if (mtimeMs !== undefined) utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
    return p;
  };
  return { root, home, mediaDir, db, put };
}

function teardown(ctx: ReturnType<typeof setup>) {
  ctx.db.close();
  rmSync(ctx.root, { recursive: true, force: true });
}

describe("citedMediaRelativePaths: every form found on a real DB", () => {
  test("a MEDIA: line, appended by the end-of-turn sweep", () => {
    const ctx = setup();
    const abs = ctx.put("photo.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`sure, here it is\nMEDIA:${abs}\n`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["photo.png"]));
    teardown(ctx);
  });

  test("a bare absolute path in prose, plain and between backticks, and its `~` form", () => {
    const ctx = setup();
    const abs = ctx.put("a/screenshot.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`see \`${abs}\` for the diff`);
    const tildeAbs = ctx.put("b/tilde.png");
    const tilde = `~/.topics/media/b/tilde.png`;
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m2', ?)").run(`also saved at ${tilde}.`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["a/screenshot.png", "b/tilde.png"]));
    void tildeAbs;
    teardown(ctx);
  });

  test("tasks.preview_image and task_comments.media (a JSON array)", () => {
    const ctx = setup();
    const previewAbs = ctx.put("task-previews/card.png");
    ctx.db.query("INSERT INTO tasks (id, text, preview_image) VALUES ('t1', 'a card', ?)").run(previewAbs);
    const attachAbs = ctx.put("task-previews/attach.png");
    ctx.db.query("INSERT INTO task_comments (id, task_id, content, media) VALUES ('c1', 't1', 'see this', ?)")
      .run(JSON.stringify([attachAbs]));
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["task-previews/card.png", "task-previews/attach.png"]));
    teardown(ctx);
  });

  test("a /media/<rel> URL and a file:// URL", () => {
    const ctx = setup();
    ctx.put("preview.png");
    ctx.put("x/local.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run("![preview](/media/preview.png) ok");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m2', ?)").run(`open file://${join(ctx.mediaDir, "x/local.png")} now`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["preview.png", "x/local.png"]));
    teardown(ctx);
  });

  test("/api/media?path=<abs>, plain and %2F-encoded", () => {
    const ctx = setup();
    const a = ctx.put("api-a.png");
    const b = ctx.put("api-b.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`<img src="/api/media?path=${a}">`);
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m2', ?)").run(`/api/media?path=${encodeURIComponent(b)}`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["api-a.png", "api-b.png"]));
    teardown(ctx);
  });

  test("the zstd blobs of blocks, tool_calls and message_tool_outputs.body carry the same forms", () => {
    const ctx = setup();
    const blockAbs = ctx.put("from-block.png");
    const toolAbs = ctx.put("from-toolcall.png");
    const outputAbs = ctx.put("from-output.png");
    const big = "x".repeat(600); // over encodeCol's threshold, so it actually compresses
    ctx.db.query("INSERT INTO messages (id, blocks, tool_calls) VALUES ('m1', ?, ?)").run(
      compress(JSON.stringify({ pad: big, text: `see ${blockAbs}` })),
      compress(JSON.stringify({ pad: big, args: { path: toolAbs } })),
    );
    ctx.db.query("INSERT INTO message_tool_outputs (message_id, body) VALUES ('m1', ?)").run(
      compress(JSON.stringify({ pad: big, result: outputAbs })),
    );
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(
      new Set(["from-block.png", "from-toolcall.png", "from-output.png"]),
    );
    teardown(ctx);
  });

  test("JSON's escaped slash (\\/) decodes before matching, and NFC normalization holds", () => {
    const ctx = setup();
    const abs = ctx.put("città/foto.png"); // NFC form, as the filesystem has it
    const nfd = abs.normalize("NFD"); // what a client that never normalizes may send
    const escaped = JSON.stringify({ text: `a path: ${nfd}` }); // JSON.stringify never escapes "/", so do it by hand
    const withEscapedSlashes = escaped.replace(/\//g, "\\/");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(withEscapedSlashes);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["città/foto.png"]));
    teardown(ctx);
  });

  test("a capture never crosses a line break: the reference on the line after an anchor is not lost", () => {
    const ctx = setup();
    const a = ctx.put("line-one.png");
    const b = ctx.put("line-two.png");
    // A long run-on line right before another path, with no blank line between: a regex whose
    // capture group is greedy across `\n` would consume `b`'s reference as part of `a`'s line.
    const longRunOn = `${"word ".repeat(200)}${a}`;
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`${longRunOn}\n${b}\n`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["line-one.png", "line-two.png"]));
    teardown(ctx);
  });

  test("a folder named in prose is not a reference to everything inside it", () => {
    const ctx = setup();
    ctx.put("task-previews/a.png");
    ctx.put("task-previews/b.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(
      `everything is under ${join(ctx.mediaDir, "task-previews")} these days`,
    );
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set());
    teardown(ctx);
  });
});

describe("workingSetMediaRelativePaths: cited or recent, nothing else", () => {
  test("a cited file, a recent uncited one and an old uncited one", () => {
    const ctx = setup();
    const now = Date.UTC(2026, 10, 30);
    const day = 24 * 60 * 60 * 1000;
    const citedAbs = ctx.put("cited.png", now - 10 * day);
    ctx.put("recent.png", now - (MEDIA_RECENT_DAYS - 1) * day);
    ctx.put("old.png", now - (MEDIA_RECENT_DAYS + 1) * day);
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`MEDIA:${citedAbs}`);
    expect(workingSetMediaRelativePaths(ctx.db, ctx.mediaDir, { now, homeDir: ctx.home })).toEqual(["cited.png", "recent.png"]);
    teardown(ctx);
  });
});

describe("the four defects of card dcf85590", () => {
  test("D1: a name with spaces, parentheses or an apostrophe is still found", () => {
    const ctx = setup();
    const a = ctx.put("Screenshot 2026-11-28 alle 10.30.00.png");
    ctx.put("image(1).png");
    ctx.put("it's.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(
      `MEDIA:${a}\nMEDIA:${join(ctx.mediaDir, "image(1).png")}\nMEDIA:${join(ctx.mediaDir, "it's.png")}`,
    );
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(
      new Set(["Screenshot 2026-11-28 alle 10.30.00.png", "image(1).png", "it's.png"]),
    );
    teardown(ctx);
  });

  test("D2: a file saved in NFD and cited in NFC ships under its on-disk name", () => {
    const ctx = setup();
    const nfd = "città/foto.png";
    ctx.put(nfd);
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', ?)").run(`MEDIA:${ctx.mediaDir}/${nfd.normalize("NFC")}`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set([nfd]));
    teardown(ctx);
  });

  test("D3: columns outside the chat tables are read too", () => {
    const ctx = setup();
    ctx.db.exec("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE topics (id TEXT PRIMARY KEY, browser_state TEXT);");
    const a = ctx.put("panel.png");
    const b = ctx.put("browser.png");
    const c = ctx.put("thinking.png");
    ctx.db.query("INSERT INTO ui_state VALUES ('k', ?)").run(JSON.stringify({ panes: [{ url: `file://${a}` }] }));
    ctx.db.query("INSERT INTO topics VALUES ('t', ?)").run(compress(`{"u":"${b}","pad":"${"x".repeat(600)}"}`));
    ctx.db.exec("ALTER TABLE messages ADD COLUMN thinking TEXT");
    ctx.db.query("INSERT INTO messages (id, thinking) VALUES ('m1', ?)").run(`saved to ${c}`);
    expect(citedMediaRelativePaths(ctx.db, ctx.mediaDir, ctx.home)).toEqual(new Set(["panel.png", "browser.png", "thinking.png"]));
    teardown(ctx);
  });

  test("D4: a failing query stops the run instead of citing nothing", () => {
    const ctx = setup();
    ctx.put("a.png");
    const broken = { query: () => { throw new Error("unable to open database file"); } };
    expect(() => citedMediaRelativePaths(broken as never, ctx.mediaDir, ctx.home)).toThrow("unable to open database file");
    teardown(ctx);
  });

  test("the scan streams rows with iterate(), never all()", () => {
    const ctx = setup();
    ctx.put("a.png");
    ctx.db.query("INSERT INTO messages (id, content) VALUES ('m1', 'x')").run();
    const real = ctx.db.query.bind(ctx.db);
    const used: string[] = [];
    const spy = { query: (sql: string) => { const q = real(sql); if (sql.startsWith("SELECT") && sql.includes("FROM \"")) { const it = q.iterate.bind(q); const all = q.all.bind(q); q.iterate = ((...a: never[]) => { used.push("iterate"); return it(...a); }) as never; q.all = ((...a: never[]) => { used.push("all"); return all(...a); }) as never; } return q; } };
    citedMediaRelativePaths(spy as never, ctx.mediaDir, ctx.home);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((u) => u === "iterate")).toBe(true);
    teardown(ctx);
  });
});
