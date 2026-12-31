/**
 * La traduzione di una violazione di CHECK, provata sugli errori VERI di
 * SQLite: il messaggio (`CHECK constraint failed: <espressione>`) è un dettaglio
 * del motore, e una stringa scritta a mano nel test proverebbe solo che il test
 * e il codice sono d'accordo fra loro. Qui l'errore lo produce il DB.
  * @covers KANBAN-51
 */
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { checkConstraintBody, parseTaskPatch } from "./task-patch";
import { TASKS_DDL, TASKS_FK_STUBS_DDL } from "../db/test-schema";

const noPreview = () => ({ ok: false as const, reason: "not used in this test" });

/** Esegue la scrittura e restituisce l'errore che il DB ha alzato. */
function violazione(run: (db: Database) => void): unknown {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY)`);
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  try {
    run(db);
  } catch (e) {
    return e;
  }
  throw new Error("la scrittura è passata: il vincolo non ha morso");
}

const inserisci = (cols: string, vals: unknown[]) => (db: Database) =>
  db.prepare(
    `INSERT INTO tasks (id, project_id, text, created_at, updated_at, ${cols}) ` +
    `VALUES ('t1', 'pX', 'x', '2026-08-13', '2026-08-13', ${vals.map(() => "?").join(", ")})`,
  ).run(...vals as any[]);

describe("checkConstraintBody: la regola a parole al posto dell'SQL", () => {
  test("priority fuori range: 400 col range, e zero SQL nel messaggio", () => {
    const body = checkConstraintBody(violazione(inserisci("priority", [9])));
    expect(body).not.toBeNull();
    expect(body!.code).toBe("invalid_input");
    expect(body!.fields).toEqual(["priority"]);
    expect(body!.error).toContain("da 0 a 4");
    expect(body!.error).not.toContain("BETWEEN");
  });

  test("status fuori dominio: il messaggio elenca i valori ammessi", () => {
    const body = checkConstraintBody(violazione(inserisci("status", ["quasi_fatto"])));
    expect(body!.fields).toEqual(["status"]);
    expect(body!.error).toContain("backlog");
    expect(body!.error).toContain("done");
    expect(body!.error).not.toContain("CHECK");
  });

  test("un CHECK che questo file non conosce: niente SQL comunque", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE q (n INTEGER CHECK(n > 100))");
    const err = (() => { try { db.run("INSERT INTO q (n) VALUES (1)"); } catch (e) { return e; } })();
    const body = checkConstraintBody(err);
    expect(body!.code).toBe("invalid_input");
    expect(body!.fields).toEqual([]);
    expect(body!.error).not.toContain("CHECK");
  });

  test("un errore che NON è un CHECK resta un 500: `null`", () => {
    expect(checkConstraintBody(new Error("boom"))).toBeNull();
    // Una FK violata non è un dominio chiuso: qui la traduzione non entra.
    const fk = violazione(inserisci("blocked_by_task_id", ["non-esiste"]));
    expect(checkConstraintBody(fk)).toBeNull();
  });
});

describe("autoMergeIntent: human-only, same treatment as stayLocal", () => {
  test("a human caller can set it (camelCase and snake_case)", () => {
    const camel = parseTaskPatch({ autoMergeIntent: "yes" }, "human", noPreview);
    expect(camel).toEqual({ ok: true, patch: { autoMergeIntent: "yes" } });
    const snake = parseTaskPatch({ auto_merge_intent: "no" }, "human", noPreview);
    expect(snake).toEqual({ ok: true, patch: { autoMergeIntent: "no" } });
  });

  test("a value outside board/yes/no is a named 400, not a silent drop", () => {
    const out = parseTaskPatch({ autoMergeIntent: "sometimes" }, "human", noPreview);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.errors).toEqual([{ field: "autoMergeIntent", reason: expect.stringContaining("board, yes, no") }]);
  });

  test("an agent's own update cannot touch it: same outcome as stayLocal in agent scope", () => {
    const agentIntent = parseTaskPatch({ autoMergeIntent: "yes" }, "agent", noPreview);
    const agentStayLocal = parseTaskPatch({ stayLocal: true }, "agent", noPreview);
    expect(agentIntent.ok).toBe(false);
    expect(agentStayLocal.ok).toBe(false);
  });
});

/** @covers MACHINE-20 */
describe("requires: what the card needs from a machine", () => {
  test("a valid list is kept sorted, null clears it, for a person and for an agent", () => {
    expect(parseTaskPatch({ requires: ["tool:git", "os:macos"] }, "human", noPreview)).toEqual({ ok: true, patch: { requires: ["os:macos", "tool:git"] } });
    expect(parseTaskPatch({ requires: null }, "agent", noPreview)).toEqual({ ok: true, patch: { requires: null } });
  });

  test("a token outside the grammar is a named 400", () => {
    const out = parseTaskPatch({ requires: ["os:amiga"] }, "human", noPreview);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.errors[0]!.field).toBe("requires");
  });
});

describe("parseTaskPatch: a restart question never reaches a person", () => {
  const parse = (body: unknown) => parseTaskPatch(body, "agent", noPreview);
  test("irreversible class does not save a restart ask", () => {
    const r = parse({ human_ask: "Riavvio il server?", human_ask_class: "irreversible" }); // allow-italian: agent words
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("restart-when-idle");
  });
  test("same ask without a class is refused", () => {
    expect(parse({ human_ask: "Ok al riavvio con la variabile?" }).ok).toBe(false); // allow-italian: agent words
  });
  test("a router restart passes", () => {
    expect(parse({ human_ask: "Riavvio il router?", human_ask_class: "irreversible", human_ask_options: ["Sì", "No"], human_ask_short: "Procedo?", human_ask_yes: "Si fa." }).ok).toBe(true); // allow-italian: agent words
  });
  test("a real irreversible ask passes", () => {
    expect(parse({ human_ask: "Cancello i dati del cliente?", human_ask_class: "irreversible", human_ask_options: ["Sì", "No"], human_ask_short: "Procedo?", human_ask_yes: "Si fa." }).ok).toBe(true); // allow-italian: agent words
  });
});

describe("restartAskRefusal: the words decide, the target is outside Topics", () => {
  test("options on a comment go through the same words", async () => {
    const { restartAskRefusal } = await import("../../shared/ask-class");
    expect(restartAskRefusal("Can I restart the daemon?")).toContain("restart-when-idle");
    expect(restartAskRefusal("Restart the router?")).toBeNull();
    expect(restartAskRefusal("Delete the customer data?")).toBeNull();
  });
});
