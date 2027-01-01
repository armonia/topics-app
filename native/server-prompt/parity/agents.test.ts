/**
 * @covers RUSTSRV-05
 * The agents part of the crate on inputs, files and rows, held to what Bun
 * answered on the same ones (`agents.cases.json`). The functions of `shared/`
 * are asked live.
 *
 *   cargo build --release --manifest-path native/server-prompt/Cargo.toml
 *   bun test ./native/server-prompt/parity/agents.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contextLevel } from "../../../shared/context-thresholds";
import { contextWindowFor, stripLongWindowMarker, windowCoveringMeasure, windowModelFor } from "../../../shared/context-window";
import { slugTabName, taskTabContextId, taskTabContextIdOf, workspaceTwinContextId } from "../../../shared/task-tab-context";
import { startDriver } from "./run";
import { recordedCases } from "../../recorded";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-agents-")));
// `cwd`: a folder such as `~user` is read against the folder of the run.
const cases = recordedCases(import.meta.path, { root, cwd: process.cwd() });
/** A case's name: what was asked, without this run's folder. */
const keyOf = (op: string, args: unknown) => `${op} ${JSON.stringify(args)}`.replaceAll(root, "@");
let driver: ReturnType<typeof startDriver>;
beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver?.stop(); rmSync(root, { recursive: true, force: true }); });

async function rust(op: string, args: unknown) {
  return driver.ask("agents", op, args);
}
// A slice through a surrogate pair leaves a lone surrogate in Bun; Rust strings
// cannot hold one and write U+FFFD, which is what reaches the wire as UTF-8 too.
const wellFormed = (_: string, v: unknown) => (typeof v === "string" ? (v as string & { toWellFormed(): string }).toWellFormed() : v);
/** What Bun answers, in the driver's shape. */
function bun(fn: () => unknown) {
  try {
    return { ok: JSON.parse(JSON.stringify(fn() ?? null), wellFormed) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
async function same(op: string, args: unknown) {
  const expected = cases.take(keyOf(op, args));
  expect(await rust(op, args), `${op} ${JSON.stringify(args)}`).toEqual(expected as never);
}
/**
 * The project stores come in the order the filesystem lists their folders, and the
 * cards in the order it lists the files: those runs of entries are sorted on both
 * sides, the agents' stores stay first and in their order.
 */
function inOneOrder(answer: any): any {
  const byText = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  const projectsSorted = (list: any[], of: (x: any) => unknown) => {
    const isProject = (x: any) => String(of(x)).startsWith("project:");
    return [...list.filter((x) => !isProject(x)), ...list.filter(isProject).sort(byText)];
  };
  const ok = structuredClone(answer).ok;
  const agents = ok.stores.filter((s: any) => !s.id.startsWith("project:")).length;
  ok.labels = [...ok.labels.slice(0, agents), ...ok.labels.slice(agents).sort()];
  ok.stores = projectsSorted(ok.stores, (s) => s.id);
  for (const store of ok.stores) store.cards?.sort(byText);
  ok.problems = projectsSorted(ok.problems, (p) => p.storeId);
  ok.search.sort(byText);
  return { ok };
}
/** The same against a function of `shared/`. */
async function live(op: string, args: unknown, fn: () => unknown) {
  expect(await rust(op, args), `${op} ${JSON.stringify(args)}`).toEqual(bun(fn) as never);
}
function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const MODELS = [null, "", "claude-opus-5", "claude-opus-5[1m]", "claude-opus-5-6", "claude-opus-5-9", "claude-opus-6 [beta]", "claude-sonnet-4-5-20250929",
  "claude-haiku-4-5", "claude-opus-4", "opus", "claude-code:sonnet", "x/opus", "gpt-4o-mini-2024", "gpt-5-codex", "o3", "gemini-2.5-pro", "muse-spark-1.3",
  "fable", "my-haiku", "llama-local", "openrouter/claude-sonnet-5-7", "CLAUDE-OPUS-4-8", "claude-fable-5-2", "claude-sonnet-5-context-1m"];

describe("windows, levels and tab ids", () => {
  test("window of every model, declared and not", async () => {
    for (const model of MODELS) {
      for (const declared of [undefined, 0, 4096]) await live("window", { model, declared }, () => contextWindowFor(model, declared));
    }
  });
  test("window model, covering measure, marker", async () => {
    for (const perCall of MODELS.slice(0, 8)) {
      for (const requested of MODELS.slice(0, 8)) await live("windowModel", { perCall, requested }, () => windowModelFor(perCall, requested));
    }
    for (const model of MODELS) {
      if (model) await live("strip", { model }, () => stripLongWindowMarker(model));
      for (const used of [0, 250_000.5, 2_000_000]) {
        await live("covering", { tokens: 200_000, known: true, model, used }, () => windowCoveringMeasure({ tokens: 200_000, known: true }, model, used));
      }
    }
  });
  test("levels", async () => {
    for (const percent of [0, 69.9, 70, 90, 100]) {
      for (const used of [undefined, 199_999, 200_000, 400_000]) await live("level", { percent, used }, () => contextLevel(percent, used));
    }
  });
  test("task tab ids", async () => {
    for (const name of [undefined, "", "Login page", "Èlan  ²x ﬁ", "a".repeat(31) + "--b", "___", "İstanbul"]) {
      const args = { taskId: "0123456789ab", topicId: "fedcba9876", name, context: "task-1_ws" };
      const id = taskTabContextId(args.taskId, args.topicId, name);
      await live("taskTab", args, () => [slugTabName(name), id, workspaceTwinContextId(id), taskTabContextIdOf(args.context)]);
    }
  });
});

describe("rows", () => {
  const file = join(root, "rows.db");
  const db = new Database(file, { create: true });
  db.run("CREATE TABLE tasks (id TEXT, project_id TEXT, text TEXT, status TEXT, priority INTEGER, updated_at TEXT, dispatch_state TEXT, archived INTEGER, parent_task_id TEXT, assigned_topic_id TEXT)");
  db.run("CREATE TABLE topics (id TEXT, session_key TEXT)");
  db.run("CREATE TABLE task_attempts (task_id TEXT, topic_id TEXT)");

  test("empty board, then a full one", async () => {
    await same("board", { db: file });
    const add = db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?)");
    const statuses = ["backlog", "todo", "in_progress", "review", "done", "weird"];
    for (let i = 0; i < 20; i++) {
      add.run(`t${i}`, "p", i === 3 ? "  \u0001a\n\n b\u00a0\ufeff " : i === 4 ? "x".repeat(176) + "😀😀😀" : i === 5 ? null : i === 6 ? " " : `card ${i}`,
        statuses[i % 6]!, i % 4 === 0 ? null : i % 4, `2026-01-${String(i % 9).padStart(2, "0")}`, i % 3 === 0 ? "" : i % 3 === 1 ? null : "running",
        i === 7 ? 1 : i % 2 ? 0 : null, i === 8 ? "t1" : i === 9 ? "gone" : null, i === 1 ? "topic-a" : null);
    }
    await same("board", { db: file });
  });
  test("missing schema", async () => {
    const empty = join(root, "empty.db");
    const other = new Database(empty, { create: true });
    other.run("CREATE TABLE x (y)");
    await same("board", { db: empty });
    await same("card", { db: empty, session: "s" });
    await same("cardTopic", { db: empty, topic: "t" });
  });
  test("card of a session, card topics", async () => {
    db.run("INSERT INTO topics VALUES ('topic-a','s-a'), ('topic-b','s-b'), ('topic-c','s-c')");
    db.run("INSERT INTO task_attempts VALUES ('t2','topic-b')");
    db.run("UPDATE tasks SET assigned_topic_id='topic-d', status='todo', archived=0 WHERE id='t10'");
    for (const session of ["", "s-a", "s-b", "s-c", "nope"]) await same("card", { db: file, session });
    for (const topic of [null, "", "topic-a", "topic-d", "nope"]) await same("cardTopic", { db: file, topic });
  });
  test("ceiling: threshold, nudge and decision", async () => {
    for (const raw of [undefined, "", "  ", "0", "-1", "12.9", "1e3", "0x10", "Infinity", "inf", "nan", " 250000 ", "1_000", ".5"]) {
      await same("ceilingTokens", { raw });
    }
    for (const used of [0, 1499, 1500, 345_678]) await same("nudge", { used });
    db.run("CREATE TABLE session_context (session_key TEXT PRIMARY KEY, used_tokens INTEGER, window_tokens INTEGER, model TEXT, estimated INTEGER, updated_at TEXT)");
    for (const [ceiling, topic] of [[0, "topic-d"], [1000, null], [1000, "topic-d"]] as const) {
      const expected = cases.take(`enforce ${ceiling} ${topic}`);
      // No measure in the table: `used` is 0.
      expect(await rust("enforce", { db: file, topic, ceiling, provider: "other", used: 0 })).toEqual({ ok: expected });
    }
  });
});

describe("engine home", () => {
  const home = join(root, "engine");
  const ws = (id: string) => join(root, "ws", id);
  const identities: Record<string, string> = {
    a: "# Ada\n\n  Keeps the books  \nmore\n",
    b: "# IDENTITY.md - Who Am I?\r\n\r\n- **Name:** Visione (id `gtm`)\r\n- **Creature:** plans launches\r\n",
    c: "- **Name:** Nameless\n- **Role:**\n- **Job:** never read\n",
    d: "# Only a title\n## Then a heading\n",
    e: "no heading at all",
    f: "\n\n  **Name:**\t Spaced \n",
  };

  test("unconfigured", async () => {
    await same("agents", { home: "" });
    await same("agents", { home });
    await same("accounts", { home, accounts: ["x"] });
    write(join(home, "engine.json"), "{ nope");
    await same("agents", { home });
    await same("accounts", { home, accounts: ["x"] });
  });

  test("agents and account owners", async () => {
    for (const [id, text] of Object.entries(identities)) write(join(ws(id), "IDENTITY.md"), text);
    const agents: Record<string, unknown> = { z: { note: "no workspace" }, 10: { workspace: ws("missing"), account: "ten" } };
    for (const id of Object.keys(identities)) agents[id] = { workspace: ws(id), ...(id === "a" ? { account: "main" } : id === "b" ? { account: "" } : {}) };
    write(join(home, "engine.json"), JSON.stringify({ agents }));
    await same("agents", { home });
    const accounts = ["main", "ten", "default", "", "other"];
    await same("accounts", { home, accounts });
  });

  test("an unreadable IDENTITY.md and a null document are errors on both sides", async () => {
    const bad = join(root, "bad");
    mkdirSync(join(bad, "ws", "IDENTITY.md"), { recursive: true });
    write(join(bad, "engine.json"), JSON.stringify({ agents: { x: { workspace: join(bad, "ws") } } }));
    expect("error" in (await rust("agents", { home: bad }))).toBe(cases.take("bad identity is an error"));
    write(join(bad, "engine.json"), "null");
    write(join(bad, "memory-stores.json"), "null");
    for (const op of ["agents", "roles", "stores"]) expect("error" in (await rust(op, { home: bad, agents: [] })), op).toBe(cases.take(`null document ${op} is an error`));
  });

  test("tool filter", async () => {
    for (const body of [null, {}, { mode: "some" }, { mode: "all" }, { mode: "selected", servers: ["a", "", "  ", 3, "a", "b "] }, { mode: "selected", servers: "a" }]) {
      await same("parseFilter", { body });
    }
    const agents = [{ id: "a", name: "A", job: "", workspace: "/w/a/" }, { id: "b", name: "B", job: "", workspace: "/w/b" }];
    const fleet = [{ name: "s", tools: ["mcp__s__x"] }, { name: "t", tools: ["mcp__t__y"] }];
    const filters = { a: { mode: "selected" as const, servers: ["t"] } };
    const specs = ["mcp__s__x", "mcp__t__y", "Read"];
    for (const workspace of [null, "", "/w/a", "/w/b//", "/else"]) {
      await same("turnTools", { workspace, agents, filters, fleet, specs });
    }
  });

  test("slugs", async () => {
    for (const name of ["Rino Gaetano", "  Éva-Ñ 2 ", "___", "", "İ x", "ﬁre"]) await same("slug", { name });
  });

  test("create agent: the files written and every refusal", async () => {
    const seeds = [undefined, '{"other":1.50,"10":[],"agents":{"old":{"workspace":"/w","x":{}}}}', "[]", '{"agents":null}', '{"agents":"s"}', "7", "{ nope"];
    const inputs = [{ name: " Nuovo Agente ", job: " does it ", character: " calm\nand slow " }, { name: "Old", job: "j" }, { name: "Constructor", job: "j" },
      { name: "", job: "j" }, { name: "x", job: "  " }, { name: "!!!", job: "j" }];
    const now = 1_767_323_045_007;
    for (const seed of seeds) {
      for (const input of inputs) {
        const [b, r] = [join(root, "create-b"), join(root, "create-r")];
        for (const dir of [b, r]) {
          rmSync(dir, { recursive: true, force: true });
          if (seed !== undefined) write(join(dir, "engine.json"), seed);
        }
        const note = `${seed} ${input.name}`;
        const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8").replaceAll(dir, "@");
        const made = cases.take(`create ${note}`);
        const expected = made.answer;
        const got = await rust("create", { home: r, root: join(r, "agents"), input, now });
        if ("error" in expected) {
          expect(got, note).toHaveProperty("error");
          // Bun words the `JSON.parse` and `TypeError` failures itself.
          if (/required|usable|already/.test(expected.error!)) expect(got).toEqual(expected);
          continue;
        }
        expect(JSON.parse(JSON.stringify(got).replaceAll(r, "@")), note).toEqual(expected);
        expect(read(r, "engine.json"), note).toBe(made.engine!);
        const identity = join("agents", (expected as { ok: { id: string } }).ok.id, "IDENTITY.md");
        expect(read(r, identity)).toBe(made.identity!);
        expect(readdirSync(join(r, "backups")).length).toBe(made.backups!);
      }
    }
  });

  test("roles", async () => {
    const dir = join(root, "roles");
    for (const text of [undefined, "x", "[]", "5", JSON.stringify({ roles: { "agent:a": "retired", b: "nope", 2: "index" }, outside: [null, 3, { id: "m", role: "reader", injects: true, label: "", dataDir: "/d", hookMarker: 4 }, { id: "n", role: "source", injects: true, label: "N", storeId: "s", settingsFile: "f" }, { id: 1, role: "reader" }, { id: "o", role: "boss" }] })]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      if (text !== undefined) write(join(dir, "memory-stores.json"), text);
      await same("roles", { home: dir });
    }
  });

  test("stores: discovery, problems and search", async () => {
    const dir = join(root, "mem");
    const projects = join(dir, "projects");
    const agents = [{ id: "a", name: "A", job: "", workspace: join(dir, "a") }, { id: "b", name: "B", job: "", workspace: join(dir, "b") }];
    write(join(dir, "a/memory/MEMORY.md"), "- x\n".repeat(130));
    write(join(dir, "a/memory/one.md"), '---\nname: "Quoted one"\ndescription:  spaced words  \nmetadata:\n  type: feedback\n---\nBody with NEEDLE inside.\n');
    write(join(dir, "a/memory/Two.md"), "---\r\nname:\r\ntype:\r\n  user\r\n---\r\n" + "İ".repeat(100) + " needle " + "y".repeat(200));
    write(join(dir, "a/memory/é.md"), "no front matter, a needle 😀".padStart(300, "😀"));
    write(join(dir, "a/memory/ARCHIVE.md"), "needle");
    mkdirSync(join(dir, "a/memory/dir.md"));
    write(join(projects, "-home-x-my-app/memory/card.md"), "---\nname: 'c'\n---\n");
    write(join(projects, "-solo/memory/MEMORY.md"), "z".repeat(25_001));
    write(join(projects, "empty/memory/MEMORY.md"), "");
    write(join(projects, "nomemory/x"), "");
    write(join(dir, "engine.json"), JSON.stringify({ agents: { b: { memory: [{ storeId: "agent:a", scope: "shared" }, { storeId: "project:-solo", scope: "readonly" }, { storeId: "none", scope: "shared" }, { storeId: "agent:a", scope: "own" }, null] }, a: { memory: "x" } } }));
    for (const query of ["", " NeeDLe ", "quoted", "spaced words", "absent", "dir"]) {
      const args = { home: dir, agents, projects, query };
      expect(inOneOrder(await rust("stores", args)), `stores ${query}`).toEqual(inOneOrder(cases.take(keyOf("stores", args))) as never);
    }
    for (const env of [undefined, "  ", "~", "~/cfg/../c", "~user", "/abs//x/"]) {
      await same("claudeHome", { home: "/h", dir: env });
    }
  });

  test("card files: read, write, archive and refused names", async () => {
    const [b, r] = [join(root, "cards-b"), join(root, "cards-r")];
    write(join(b, "one.md"), "  first  ");
    write(join(b, "two.md"), "second\n\n");
    cpSync(b, r, { recursive: true });
    const clean = (dir: string, value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(dir, "@").replace(/\d{4}-\d\d-\d\dT[\d-]+Z/g, "T"));
    const state = (dir: string) => readdirSync(dir).sort().map((n) => (n === "backups" ? [n, readdirSync(join(dir, n)).length] : [n, n.includes(".") ? readFileSync(join(dir, n), "utf8") : "dir"]));
    const steps: [string, string, string?][] = [["readCard", "one.md"], ["readCard", "missing.md"], ["readCard", "one.txt"], ["readCard", "../x.md"], ["readCard", "/etc/x.md"], ["readCard", "a/../one.md"],
      ["writeCard", "three.md", "new"], ["writeCard", "one.md", "changed"], ["writeCard", "..md", "dots"], ["archiveCard", "one.md"], ["archiveCard", "two.md"], ["archiveCard", "gone.md"], ["archiveCard", "ARCHIVE.md"]];
    for (const [op, name, content] of steps) {
      // Archiving the archive backs it up twice: within one millisecond the two
      // backups share a name and one survives.
      const archive = name === "ARCHIVE.md";
      const kept = (dir: string) => state(dir).filter(([n]) => !archive || n !== "backups");
      const made = cases.take(`card ${op} ${name}`);
      const got = await rust(op, { store: r, file: name, content });
      expect(clean(r, got), `${op} ${name}`).toEqual(made.answer);
      expect(kept(r), `${op} ${name}`).toEqual(made.state);
      await Bun.sleep(2);
    }
  });
});
