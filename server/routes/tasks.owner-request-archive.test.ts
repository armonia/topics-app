/**
 * AN AGENT DOES NOT DROP IN SILENCE WHAT THE OWNER ASKED FOR.
 *
 * The real case: the owner asked in a chat for an interactive breadcrumb, the
 * chat opened card A quoting them, A's agent opened card B with no quote, and
 * another agent archived B with a note about something else.
 *
 * @covers KANBAN-OWNER-ARCHIVE-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx, rawCall } from "./tasks-test-support";
import { internalRequest, STOP_CAUSE_HEADER } from "../lib/abort-cause";
import type { RouteHandler } from "../types";

const ASKED = "quando si tratta di un sotto livello deve essere un breadcrumb interattivo in alto";
const QUOTING = "Superata: «deve essere un Breadcrumb, interattivo in alto» è già in un'altra card.";
const OFF_TOPIC = "tab Area superata";
const BIRTH = "2026-12-17T22:00:00.000Z";

let db: Database;
let r: RouteHandler;
let aborted: string[];

/** A card written straight in the table: birth, author and lineage are the facts under test. */
function card(id: string, over: Record<string, unknown> = {}) {
  const row = {
    id, project_id: "pX", text: id, description: null, status: "todo", created_at: BIRTH, updated_at: BIRTH,
    created_by: "agent:session", ...over,
  } as Record<string, string | number | null>;
  const cols = Object.keys(row);
  db.query(`INSERT INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...Object.values(row));
}
function message(chat: string, content: string, over: { at?: string; blocks?: string; author?: string | null } = {}) {
  db.query("INSERT INTO messages (id, session_key, role, content, blocks, timestamp, author_person_id) VALUES (?, ?, 'user', ?, ?, ?, ?)")
    .run(crypto.randomUUID(), `key-${chat}`, content, over.blocks ?? null, over.at ?? "2026-12-17T21:00:00.000Z", over.author === undefined ? "owner" : over.author);
}
const rowOf = (id: string) => db.query("SELECT archived, status, parent_task_id AS parent, assigned_topic_id AS chat FROM tasks WHERE id = ?").get(id) as { archived: number; status: string; parent: string | null; chat: string | null };
const threadOf = (id: string) => (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as { content: string }[]).map((c) => c.content);
const url = (id: string) => `/api/boards/pX/tasks/${id}`;
/** What an agent's shell sends: no interface mark. */
const archiveAsAgent = async (id: string, note?: string, query = "") =>
  (await rawCall(r, "DELETE", url(id) + query, note === undefined ? undefined : { note }))!;

beforeEach(() => {
  db = freshDb();
  db.run("CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT NOT NULL)");
  db.run("CREATE TABLE installation_owners (person_id TEXT PRIMARY KEY)");
  db.run(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, timestamp TEXT, author_person_id TEXT
  )`);
  aborted = [];
  const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, resume: async () => {} } as unknown as Parameters<typeof createTasksRouter>[1];
  r = createTasksRouter(makeCtx(db, []), dispatcher, { abortTurn: async (key: string) => { aborted.push(key); } });
  db.run("INSERT INTO people (id, display_name) VALUES ('owner', 'Attilio Cianci'), ('guest', 'Ospite')");
  db.run("INSERT INTO installation_owners (person_id) VALUES ('owner')");
  for (const chat of ["request", "work-a", "work-b"]) db.query("INSERT INTO topics (id, session_key) VALUES (?, ?)").run(chat, `key-${chat}`);
  card("A", { description: `Attilio, 17/12 notte: «${ASKED}»`, created_by_topic_id: "request", assigned_topic_id: "work-a", status: "in_progress" });
  card("B", { text: "Rifinitura layout tab Area", description: "Allineare i bordi", created_by_topic_id: "work-a" });
});

describe("the archive of a card the owner's request led to", () => {
  test("a note about something else is refused before any effect", async () => {
    db.run("UPDATE tasks SET assigned_topic_id = 'work-b', dispatch_state = 'working', status = 'in_progress' WHERE id = 'B'");
    card("B1", { parent_task_id: "B" });
    const res = await archiveAsAgent("B", OFF_TOPIC);
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; error: string };
    expect(body.code).toBe("archive_needs_owner_quote");
    expect(body.error).toContain("?note=");
    expect(body.error).toContain("quando si tratta di un sotto livello");
    expect(rowOf("B")).toEqual({ archived: 0, status: "in_progress", parent: null, chat: "work-b" });
    expect(rowOf("B1").parent, "the open child is not unhooked").toBe("B");
    expect(aborted, "the agent keeps working").toEqual([]);
    expect(threadOf("B")).toEqual([]);
  });

  test("no note at all, a quote too short and invented words are refused too", async () => {
    for (const note of [undefined, "«un breadcrumb interattivo»", "«una cosa che lui non ha detto»", `senza virgolette: ${ASKED}`]) {
      expect((await archiveAsAgent("B", note)).status, String(note)).toBe(409);
    }
    expect(rowOf("B").archived).toBe(0);
  });

  test("a note that quotes the request passes and stays on the card", async () => {
    expect((await archiveAsAgent("B", QUOTING)).status).toBe(200);
    expect(rowOf("B").archived).toBe(1);
    expect(threadOf("B")).toContain(QUOTING);
  });

  test("the note is read from the query and with the other quote marks", async () => {
    card("B2", { created_by_topic_id: "work-a" });
    expect((await archiveAsAgent("B", undefined, `?note=${encodeURIComponent('fatta altrove, "di un sotto livello deve essere"')}`)).status).toBe(200);
    expect((await archiveAsAgent("B2", "fatta altrove, “di un sotto livello deve essere”")).status).toBe(200);
  });

  test("the example of the refusal is itself a valid quote", async () => {
    const { error } = await (await archiveAsAgent("B")).json() as { error: string };
    const example = error.match(/for example: («[^»]+»)/)![1]!;
    expect((await archiveAsAgent("B", example)).status).toBe(200);
  });

  test("the link survives the requeue that clears the chat of A's run", async () => {
    db.run("UPDATE tasks SET assigned_topic_id = NULL, topic_id = 'work-a' WHERE id = 'A'");
    expect((await archiveAsAgent("B", OFF_TOPIC)).status).toBe(409);
  });

  test("a lineage that loops ends", async () => {
    db.run("UPDATE tasks SET parent_task_id = 'B' WHERE id = 'A'");
    expect((await archiveAsAgent("B", OFF_TOPIC)).status).toBe(409);
  });
});

describe("who is not asked for a quote", () => {
  test("a person from the interface archives as before", async () => {
    expect((await call(r, "DELETE", url("B"), undefined, { "X-Topics-Action-Origin": "interface" }))!.status).toBe(200);
    expect(rowOf("B").archived).toBe(1);
  });

  test("a card nobody asked for", async () => {
    card("own", { description: "Il giro notturno ha trovato «un file che nessuno usa più»" });
    expect((await archiveAsAgent("own", OFF_TOPIC)).status).toBe(200);
  });

  test("a finished card", async () => {
    db.run("UPDATE tasks SET status = 'done' WHERE id = 'B'");
    expect((await archiveAsAgent("B")).status).toBe(200);
  });

  test("a delegation another node revoked", async () => {
    const at = new URL(`http://localhost${url("B")}`);
    const res = await r(internalRequest(at, { method: "DELETE", headers: { [STOP_CAUSE_HEADER]: "superseded" } }), at, at.pathname, "DELETE");
    expect(res?.status).toBe(200);
  });
});

describe("where the owner's words come from", () => {
  test("a card a person opened is a request by itself", async () => {
    card("P", { created_by: "human", text: "Sposta il pulsante in alto a destra" });
    expect((await archiveAsAgent("P")).status).toBe(409);
    expect((await archiveAsAgent("P", "«sposta il pulsante in alto»")).status).toBe(200);
  });

  test("the owner's messages in the chat that opened the card, only before it was born", async () => {
    message("request", "voglio la barra laterale più stretta");
    message("request", "un pensiero arrivato dopo la card", { at: "2026-12-18T09:00:00.000Z" });
    card("C", { created_by_topic_id: "request" });
    expect((await archiveAsAgent("C", "«un pensiero arrivato dopo la card»")).status).toBe(409);
    expect((await archiveAsAgent("C", "«voglio la barra laterale più stretta»")).status).toBe(200);
  });

  test("rows of the machine, of an agent or of a guest are not the owner's words", async () => {
    db.run("INSERT INTO topics (id, session_key) VALUES ('quiet', 'key-quiet')");
    message("quiet", "Human update on task `x`: rifai tutto da capo", { blocks: '[{"kind":"dispatched-envelope"}]' });
    message("quiet", "messaggio scritto da un altro agente", { blocks: '[{"kind":"agent-message"}]' });
    message("quiet", "correzione mandata da un altro agente", { blocks: '[{"kind":"steered","byAgent":true}]' });
    message("quiet", "una richiesta scritta da un ospite", { author: "guest" });
    card("D", { created_by_topic_id: "quiet" });
    expect((await archiveAsAgent("D", OFF_TOPIC)).status).toBe(200);
  });

  test("in a channel turn only the owner's own messages count", async () => {
    db.run("INSERT INTO topics (id, session_key) VALUES ('channel', 'key-channel')");
    message("channel", '<messaggio da="Ann (1)">vorrei un tema tutto viola</messaggio><messaggio da="Io (2)" proprietario="sì">fate il tema scuro per tutti</messaggio>', { blocks: '[{"kind":"dispatched-envelope"}]' });
    card("E", { origin_topic_id: "channel" });
    expect((await archiveAsAgent("E", "«vorrei un tema tutto viola»")).status).toBe(409);
    expect((await archiveAsAgent("E", "«fate il tema scuro per tutti»")).status).toBe(200);
  });
});

describe("the other ways a card is archived", () => {
  test("withChildren looks at the whole subtree, not only at the root", async () => {
    card("root");
    card("asked", { parent_task_id: "root", created_by: "human", text: "Metti il totale in fondo alla pagina" });
    expect((await archiveAsAgent("root", OFF_TOPIC, "?withChildren=1")).status).toBe(409);
    expect(rowOf("asked").archived).toBe(0);
    // Without it the open child is unhooked and stays: nothing of the owner's goes away.
    expect((await archiveAsAgent("root", OFF_TOPIC)).status).toBe(200);
    expect(rowOf("asked")).toMatchObject({ archived: 0, parent: null });
  });

  test("a merge asks for the same note", async () => {
    card("into");
    const merge = async (note: string) => (await rawCall(r, "POST", `${url("B")}/merge`, { intoTaskId: "into", note }))!.status;
    expect(await merge(OFF_TOPIC)).toBe(409);
    expect(rowOf("B").archived).toBe(0);
    expect(await merge(QUOTING)).toBe(200);
    expect(threadOf("B")).toContain(QUOTING);
  });

  test("so does the answer that archives the parked children", async () => {
    db.run("UPDATE tasks SET status = 'review' WHERE id = 'A'");
    db.run("UPDATE tasks SET parent_task_id = 'A', status = 'backlog' WHERE id = 'B'");
    const answer = async (note: string) => (await rawCall(r, "POST", `${url("A")}/review`, { decision: "reject", comment: "Archivia i sottotask", note }))!;
    const refused = await answer(OFF_TOPIC);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("archive_needs_owner_quote");
    expect(rowOf("B").archived).toBe(0);
    expect((await answer(QUOTING)).status).toBe(200);
    expect(rowOf("B").archived).toBe(1);
    expect(threadOf("B")).toContain(QUOTING);
  });
});

describe("a card whose description names the owner", () => {
  test("is protected without a quote: the agent's note about something else is refused, a quote passes", async () => {
    card("named", { description: "Attilio vuole il breadcrumb interattivo in alto sulla pagina" });
    const refused = await archiveAsAgent("named", OFF_TOPIC);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("archive_needs_owner_quote");
    expect(rowOf("named").archived).toBe(0);
    const passed = await archiveAsAgent("named", "archivio perché «breadcrumb interattivo in alto» non serve");
    expect(passed.ok).toBe(true);
    expect(rowOf("named").archived).toBe(1);
  });

  test("a name that is not the owner's does not protect the card", async () => {
    card("other", { description: "Ospite vuole il breadcrumb interattivo in alto sulla pagina" });
    const passed = await archiveAsAgent("other", OFF_TOPIC);
    expect(passed.ok).toBe(true);
    expect(rowOf("other").archived).toBe(1);
  });
});
