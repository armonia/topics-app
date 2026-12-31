/**
 * Who named the chats that existed before `name_source`:
 * `*-topic-name-source.sql`, run as the file on a synthetic database.
 *
 * A name the person wrote must come out «user», and so must every name that
 * could be theirs; «auto» are the bare placeholder and the names that are
 * certainly the start of the first message. Names never change here.
 * @covers CHAT-NAME-01
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MIGRATION_STEPS } from "../../scripts/lib/db/migration-steps";
import { PROJECT_ROOT, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";

const DIR = path.join(PROJECT_ROOT, "runtime/db/migrations");
const FILE = readdirSync(DIR).find((f) => f.endsWith("-topic-name-source.sql"))!;
const SQL = readFileSync(path.join(DIR, FILE), "utf-8");
const NAMES = ["Rimborsi dicembre", "Potresti sistemare la pagina dei", "New website for Bari", "New Chat", "new chat", ""];

beforeAll(() => setupTestDataDir(testTmpDir("migration-topic-name-source-data")));

describe("migration topic-name-source", () => {
  test("with the SQL alone every name is the person's, but for the bare placeholder", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
    NAMES.forEach((name, i) => db.run("INSERT INTO topics VALUES (?, ?)", [`t${i}`, name]));
    db.exec(SQL);
    const rows = db.query("SELECT name, name_source AS source, name_rounds AS rounds FROM topics ORDER BY id").all();
    expect(rows).toEqual(NAMES.map((name) => ({ name, source: name === "New Chat" ? "auto" : "user", rounds: 0 })));
    expect(() => db.run("UPDATE topics SET name_source = 'robot'")).toThrow();
    db.close();
  });

  test("the step marks the names that are the first message's first words, and changes none", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL, session_key TEXT NOT NULL)");
    db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER)");
    const chat = (id: string, name: string, ...said: string[]) => {
      db.run("INSERT INTO topics VALUES (?, ?, ?)", [id, name, `s:${id}`]);
      said.forEach((content, i) => db.run("INSERT INTO messages VALUES (?, 'user', ?, '', ?)", [`s:${id}`, content, i]));
    };
    chat("first-words", "Potresti sistemare la pagina dei", "potresti sistemare la pagina dei contatti?", "grazie");
    chat("theirs", "Pagina contatti", "potresti sistemare la pagina dei contatti?");
    chat("later-words", "Quando provo ad assegnare un", "committa", "quando provo ad assegnare un task");
    chat("one-word", "Ciao", "ciao");
    chat("empty", "Potresti sistemare la pagina dei");
    const names = () => db.query("SELECT id, name FROM topics ORDER BY id").all();
    const before = names();
    db.exec(SQL);
    MIGRATION_STEPS[FILE]!(db);
    expect(names()).toEqual(before);
    expect(db.query("SELECT id FROM topics WHERE name_source = 'auto'").all()).toEqual([{ id: "first-words" }]);
    db.close();
  });

  test("the source and the rounds survive a save, and a topic saved without them is the person's", async () => {
    const ctx = await createTestAppContext();
    const now = new Date().toISOString();
    const topic = { id: "n1", name: "New Chat", slug: "new-chat", parentId: null, links: [], sessionKey: "topic:n1", color: "#000", icon: "x", createdAt: now, updatedAt: now, archived: false };
    ctx.saveSingleTopic({ ...topic, nameSource: "auto", nameRounds: 1 });
    expect(ctx.getTopicById("n1")).toMatchObject({ nameSource: "auto", nameRounds: 1 });
    ctx.saveSingleTopic({ ...topic, name: "Rimborsi" });
    expect(ctx.getTopicById("n1")!.nameSource).toBeUndefined();
  });
});
