/**
 * Auto-naming never binds a detected project to the registry-backed coordinator.
 * @covers GLOBAL-ORCHESTRATOR-ISOLATION-01
 * @covers CHAT-NAME-01
 * @covers CHAT-NAME-02
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AppContext, StoredMessage, Topic } from "../types";
import { createAutoNameRouter } from "./autoname";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
  const pathParts = pathname.split("/");
  const patternParts = pattern.split("/");
  if (pathParts.length !== patternParts.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index]!;
    const actual = pathParts[index]!;
    if (expected.startsWith(":")) params[expected.slice(1)] = decodeURIComponent(actual);
    else if (expected !== actual) return null;
  }
  return params;
}

function makeTopic(id: string): Topic {
  return {
    id,
    name: "Global coordinator",
    slug: "global-coordinator",
    parentId: null,
    links: [],
    sessionKey: `topic:${id}`,
    color: "#5865f2",
    icon: "MessageSquare",
    createdAt: "2026-09-04T11:00:00.000Z",
    updatedAt: "2026-09-04T11:00:00.000Z",
    archived: false,
  };
}

describe("auto-name global coordinator invariant", () => {
  test("never infers or binds a project for the registry-mapped ordinary Topic", async () => {
    const db = new Database(":memory:");
    databases.push(db);
    db.run("PRAGMA foreign_keys = ON");
    db.run(`CREATE TABLE topics (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL UNIQUE
    )`);
    db.run(`CREATE TABLE global_orchestrator_sessions (
      scope TEXT PRIMARY KEY CHECK (scope = 'global'),
      topic_id TEXT NOT NULL UNIQUE REFERENCES topics(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);

    const topic = makeTopic("global-topic");
    const topics = new Map([[topic.id, topic]]);
    db.run("INSERT INTO topics (id, session_key) VALUES (?, ?)", [topic.id, topic.sessionKey]);
    db.run(
      `INSERT INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at)
       VALUES ('global', ?, '2026-09-04T11:00:00.000Z', '2026-09-04T11:00:00.000Z')`,
      [topic.id],
    );

    const messages: StoredMessage[] = [
      { id: "u1", role: "user", content: "Please inspect /work/selected", timestamp: "2026-09-04T11:01:00.000Z" },
      { id: "a1", role: "assistant", content: "I can coordinate that board.", timestamp: "2026-09-04T11:01:01.000Z" },
    ];
    const broadcasts: unknown[] = [];
    let providerResolutions = 0;
    const ctx = {
      db,
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      matchRoute,
      getTopicById: (id: string) => topics.get(id) ?? null,
      loadLocalMessages: () => messages,
      saveSingleTopic: (next: Topic) => { topics.set(next.id, next); },
      broadcastToAll: (message: unknown) => { broadcasts.push(message); },
      slugify: (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    } as unknown as AppContext;
    const router = createAutoNameRouter(ctx, {
      detectProjectPathFromMessages: () => "/work/selected",
      bindTopicToProject: () => { throw new Error("the coordinator must never be bound"); },
      resolveProvider: () => {
        providerResolutions += 1;
        throw new Error("the coordinator must not reach generic autoname provider resolution");
      },
    });

    const url = new URL(`http://topics.test/api/topics/${topic.id}/auto-name`);
    const response = await router(new Request(url, { method: "POST" }), url, url.pathname, "POST");

    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject({ suggestedProject: null });
    expect(topics.get(topic.id)?.projectPath).toBeUndefined();
    expect(broadcasts).toEqual([]);
    expect(providerResolutions).toBe(0);
  });
});

describe("naming a chat", () => {
  const SAID: StoredMessage[] = [
    { id: "u1", role: "user", content: "Potresti sistemare i rimborsi di dicembre", timestamp: "2026-12-23T08:00:00.000Z" },
    { id: "a1", role: "assistant", content: "Sistemati.", timestamp: "2026-12-23T08:00:05.000Z" },
  ];
  const longer = [...SAID, ...Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: "user" as const, content: `passo ${i}`, timestamp: "2026-12-23T09:00:00.000Z" }))];

  /** The route over one topic, with a model that answers when told to. */
  function bench(over: Partial<Topic>, answer: string | Error, messages: StoredMessage[] = SAID) {
    const db = new Database(":memory:");
    databases.push(db);
    db.run("CREATE TABLE global_orchestrator_sessions (scope TEXT, topic_id TEXT)");
    let topic: Topic = { ...makeTopic("t1"), name: "Potresti sistemare i rimborsi di", ...over };
    const calls: string[] = [];
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    const ctx = {
      db, matchRoute,
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      getTopicById: () => ({ ...topic }),
      loadLocalMessages: () => messages,
      saveSingleTopic: (next: Topic) => { topic = next; },
      broadcastToAll: () => {},
      slugify: (value: string) => value.toLowerCase().replace(/ /g, "-"),
    } as unknown as AppContext;
    const router = createAutoNameRouter(ctx, {
      detectProjectPathFromMessages: () => null,
      bindTopicToProject: () => { throw new Error("naming never binds a chat to a project"); },
      resolveProvider: () => ({
        complete: async (sent: { content: string }[]) => { calls.push(sent[0]!.content); await held; if (answer instanceof Error) throw answer; return { content: answer }; },
      }) as never,
    });
    const url = new URL("http://topics.test/api/topics/t1/auto-name");
    return {
      ask: () => router(new Request(url, { method: "POST" }), url, url.pathname, "POST"),
      settle: async () => { release(); for (let i = 0; i < 20; i++) await Promise.resolve(); },
      rename: (name: string) => { topic = { ...topic, name, nameSource: "user" }; },
      topic: () => topic, calls,
    };
  }

  test("the first words give way to the model's name, asked once by two windows", async () => {
    const b = bench({ nameSource: "auto" }, "<chat-name>Rimborsi clienti di dicembre</chat-name>");
    await b.ask();
    await b.ask();
    await b.settle();
    expect(b.calls).toHaveLength(1);
    expect(b.topic()).toMatchObject({ name: "Rimborsi clienti di dicembre", slug: "rimborsi-clienti-di-dicembre", nameSource: "auto", nameRounds: 1 });
    await b.ask();
    expect(b.calls).toHaveLength(1);
  });

  test("a name the person wrote is never touched, before the call or during it", async () => {
    const theirs = bench({ nameSource: "user" }, "<chat-name>Altro nome qualsiasi</chat-name>");
    await theirs.ask();
    expect(theirs.calls).toHaveLength(0);
    const during = bench({ nameSource: "auto" }, "<chat-name>Altro nome qualsiasi</chat-name>");
    await during.ask();
    during.rename("Il mio nome");
    await during.settle();
    expect(during.topic().name).toBe("Il mio nome");
  });

  test("an answer that is no name leaves the provisional one, and is asked for twice at most", async () => {
    const b = bench({ nameSource: "auto" }, "service error HTTP 500");
    for (let turn = 0; turn < 4; turn++) { await b.ask(); await b.settle(); }
    expect(b.calls).toHaveLength(2);
    // The count lives on the chat's own row, so a restart does not reset it.
    expect(b.topic()).toMatchObject({ name: "Potresti sistemare i rimborsi di", nameSource: "auto", nameRounds: 2 });
  });

  test("a call that fails counts as a try, at the first name and at the second look", async () => {
    const first = bench({ nameSource: "auto" }, new Error("offline"));
    for (let turn = 0; turn < 4; turn++) { await first.ask(); await first.settle(); }
    expect(first.calls).toHaveLength(2);
    const look = bench({ nameSource: "auto", nameRounds: 1, name: "Rimborsi di dicembre" }, new Error("offline"), longer);
    for (let turn = 0; turn < 3; turn++) { await look.ask(); await look.settle(); }
    expect(look.calls).toHaveLength(1);
    expect(look.topic().name).toBe("Rimborsi di dicembre");
  });

  test("a second try that works names the chat as the first would", async () => {
    const b = bench({ nameSource: "auto", nameRounds: -1 }, "<chat-name>Rimborsi clienti di dicembre</chat-name>");
    await b.ask();
    await b.settle();
    expect(b.topic()).toMatchObject({ name: "Rimborsi clienti di dicembre", nameRounds: 1 });
  });

  test("a long chat named for the first time is read from both ends, and has no second look", async () => {
    const b = bench({ nameSource: "auto" }, "<chat-name>Rimborsi clienti di dicembre</chat-name>", longer);
    await b.ask();
    await b.settle();
    expect(b.calls[0]).toContain("passo 5");
    expect(b.topic()).toMatchObject({ name: "Rimborsi clienti di dicembre", nameRounds: 2 });
  });

  test("the second look changes the name only if the subject did, and is the last", async () => {
    const same = bench({ nameSource: "auto", nameRounds: 1, name: "Rimborsi di dicembre" }, "<chat-name>SAME</chat-name>", longer);
    await same.ask();
    await same.settle();
    expect(same.topic()).toMatchObject({ name: "Rimborsi di dicembre", nameRounds: 2 });
    const moved = bench({ nameSource: "auto", nameRounds: 1, name: "Rimborsi di dicembre" }, "<chat-name>Nuovo listino del magazzino</chat-name>", longer);
    await moved.ask();
    await moved.settle();
    expect(moved.topic()).toMatchObject({ name: "Nuovo listino del magazzino", nameRounds: 2 });
    await moved.ask();
    expect(moved.calls).toHaveLength(1);
  });
});
