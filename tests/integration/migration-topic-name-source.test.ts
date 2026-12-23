/**
 * Who named the chats that existed before `name_source`:
 * `*-topic-name-source.sql`, run as the file on a synthetic database.
 *
 * A name the person wrote must come out «user», and so must every name that
 * only looks automatic: in doubt it is theirs. Names never change here.
 * @covers CHAT-NAME-01
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";

const DIR = path.join(PROJECT_ROOT, "server/db/migrations");
const FILE = readdirSync(DIR).find((f) => f.endsWith("-topic-name-source.sql"))!;
const SQL = readFileSync(path.join(DIR, FILE), "utf-8");
const NAMES = ["Rimborsi dicembre", "Potresti sistemare la pagina dei", "New website for Bari", "New Chat", "new chat", ""];

beforeAll(() => setupTestDataDir(testTmpDir("migration-topic-name-source-data")));

describe("migration topic-name-source", () => {
  test("every existing name is the person's, only the bare placeholder is not, and none changes", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
    NAMES.forEach((name, i) => db.run("INSERT INTO topics VALUES (?, ?)", [`t${i}`, name]));
    db.exec(SQL);
    const rows = db.query("SELECT name, name_source AS source, name_rounds AS rounds FROM topics ORDER BY id").all();
    expect(rows).toEqual(NAMES.map((name) => ({ name, source: name === "New Chat" ? "auto" : "user", rounds: 0 })));
    expect(() => db.run("UPDATE topics SET name_source = 'robot'")).toThrow();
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
