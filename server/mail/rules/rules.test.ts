/**
 * The rules for a mail (mail-for-agents change, track E6: rule P9).
 * @covers MAIL-09
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { freshDb, svc, PID } from "../../services/tasks-test-db";
import { createTestDb, mailbox, message, type TestDb } from "../inbox/inbox-test-support";
import { commitRound } from "../inbox/store";
import type { InboxAlert } from "../inbox/inbox";
import type { Mailbox } from "../inbox/mailboxes";
import { commandClassifier, modelRequest } from "./classify";
import { cardText, createMailRules } from "./engine";
import { actionHistory, createRule, moveRule, owedMessages, validateRule, type NewRule } from "./store";
import { ACTION_KINDS, RuleRefused, type RuleAction } from "./types";

// A type test: it stops COMPILING (typecheck:server) when someone adds a sending kind to the union.
const noSendingKind: [Extract<RuleAction["kind"], "send" | "reply" | "forward">] extends [never] ? true : false = true;

const T0 = "2026-11-29T10:00:00.000Z";
const NOW = new Date(T0);
const BOX: Mailbox = mailbox({ rulesEnabled: true, classifier: { argv: ["/bin/model"], env: {} }, adapter: { argv: ["/bin/adapter"], env: {}, canDraft: true } });
const NO_DRAFT: Mailbox = mailbox({ name: "plain", rulesEnabled: true, adapter: { argv: ["/bin/adapter"], env: {} } });

const opened: TestDb[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.dispose(); });
const fileDb = () => { const t = createTestDb(); opened.push(t); return t; };

const receive = (db: Database, engine: { onStored: (box: Mailbox, fresh: never[]) => void }, items: ReturnType<typeof message>[], isOwn = (_from: string) => false) =>
  commitRound(db, { mailbox: "box", messages: items, cursor: null, now: NOW, isOwn, onStored: (rows) => engine.onStored(BOX, rows as never[]) });

/** The engine on fakes that count what they are asked to do. */
function harness(db: Database, service = svc(freshDb()), classifyAnswer: string | null = null) {
  const seen = { alerts: [] as InboxAlert[], drafts: [] as Array<{ key: string; replyTo: string }>, classified: 0, cards: [] as string[] };
  const engine = createMailRules({
    db, mailboxes: () => [BOX], svc: service, now: () => NOW,
    classify: async () => { seen.classified++; return classifyAnswer; },
    alert: (alert) => { seen.alerts.push(alert); return "sent"; },
    draft: async (_box, request) => { seen.drafts.push(request); return "draft-1"; },
    onCardCreated: (id) => { seen.cards.push(id); },
  });
  return { engine, seen, service };
}

const rule = (patch: Partial<NewRule> = {}): NewRule => ({
  mailbox: "box", name: "from the sender", condition: { from: "sender@example.test" }, actions: [{ kind: "alert" }], ...patch,
});
const add = (db: Database, id: string, patch: Partial<NewRule> = {}) => createRule(db, id, rule(patch), [BOX], NOW);
const history = (db: Database) => actionHistory(db).map((row) => `${row.ruleId}:${row.kind}:${row.status}`).sort();

describe("una volta sola", () => {
  test("una mail e due giri: le azioni una volta", async () => {
    const db = fileDb().open();
    add(db, "r1", { actions: [{ kind: "alert" }, { kind: "card", projectId: PID }, { kind: "draft" }] });
    const { engine, seen, service } = harness(db);
    receive(db, engine, [message("m1", T0)]);
    await engine.sweep();
    await engine.sweep();
    expect(seen.alerts).toHaveLength(1);
    expect(seen.drafts).toHaveLength(1);
    expect(seen.cards).toHaveLength(1);
    expect(service.list({ scope: "project", projectId: PID }).length).toBe(1);
    expect(history(db)).toEqual(["r1:alert:done", "r1:card:done", "r1:draft:done"]);
  });

  test("la stessa mail rimessa in coda e guardata di nuovo: le azioni non raddoppiano", async () => {
    const db = fileDb().open();
    add(db, "r1");
    const { engine, seen } = harness(db);
    receive(db, engine, [message("m1", T0)]);
    await engine.sweep();
    db.query("INSERT INTO mail_rule_owed (message_row_id, mailbox, created_at) SELECT id, mailbox, ? FROM mail_messages").run(T0);
    await engine.sweep();
    expect(seen.alerts).toHaveLength(1);
    expect(actionHistory(db)).toHaveLength(1);
  });

  test("arresto a meta delle azioni: al riavvio le mancanti una volta, le fatte no", async () => {
    const t = fileDb();
    const db = t.open();
    const tasks = svc(freshDb());
    add(db, "r1", { actions: [{ kind: "alert" }, { kind: "card", projectId: PID }, { kind: "draft" }] });

    // The first process dies after the card exists and before the card action is closed: its second close throws out of the round.
    let closes = 0;
    const dying = new Proxy(db, {
      get(target, prop) {
        if (prop !== "prepare") { const value = Reflect.get(target, prop) as unknown; return typeof value === "function" ? value.bind(target) : value; }
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.startsWith("UPDATE mail_rule_actions SET status")) return statement;
          return new Proxy(statement, { get(s, key) {
            if (key === "run") return (...args: never[]) => { if (++closes === 2) throw new Error("the process stopped here"); return s.run(...args); };
            const value = Reflect.get(s, key) as unknown; return typeof value === "function" ? value.bind(s) : value;
          } });
        };
      },
    });
    const first = harness(dying, tasks);
    receive(db, first.engine, [message("m1", T0)]);
    await expect(first.engine.sweep()).rejects.toThrow("the process stopped here");
    expect(first.seen.alerts).toHaveLength(1);
    expect(first.seen.cards).toHaveLength(1);
    expect(first.seen.drafts).toHaveLength(0);
    expect(history(db)).toEqual(["r1:alert:done", "r1:card:pending", "r1:draft:pending"]);

    // A new process over the same file: the alert is not repeated, the card key makes the repeat harmless, the draft happens once.
    const second = harness(t.open(), tasks);
    await second.engine.sweep();
    await second.engine.sweep();
    expect(second.seen.alerts).toHaveLength(0);
    expect(second.seen.drafts).toHaveLength(1);
    expect(tasks.list({ scope: "project", projectId: PID }).length).toBe(1);
    expect(history(db)).toEqual(["r1:alert:done", "r1:card:done", "r1:draft:done"]);
  });
});

describe("ordine e condizioni", () => {
  test("le regole scattano nell'ordine; `stop` ferma quelle sotto", async () => {
    const db = fileDb().open();
    add(db, "r1", { name: "first", stop: true });
    add(db, "r2", { name: "second" });
    const { engine, seen } = harness(db);
    receive(db, engine, [message("m1", T0)]);
    await engine.sweep();
    expect(seen.alerts.map((a) => a.title)).toEqual(["Mail on box: first"]);

    // Without stop both fire, in the order of the list; moving a rule changes the order.
    const other = fileDb().open();
    add(other, "a", { name: "A" });
    add(other, "b", { name: "B" });
    moveRule(other, "b", 1);
    const run = harness(other);
    receive(other, run.engine, [message("m1", T0)]);
    await run.engine.sweep();
    expect(run.seen.alerts.map((a) => a.title)).toEqual(["Mail on box: B", "Mail on box: A"]);
  });

  test("un proprio invio non fa scattare regole", async () => {
    const db = fileDb().open();
    add(db, "r1");
    const { engine, seen } = harness(db);
    receive(db, engine, [message("m1", T0)], () => true);
    expect(owedMessages(db)).toHaveLength(0);
    // Even if a row were owed by mistake, the look refuses it.
    db.query("INSERT INTO mail_rule_owed (message_row_id, mailbox, created_at) SELECT id, mailbox, ? FROM mail_messages").run(T0);
    await engine.sweep();
    expect(seen.alerts).toHaveLength(0);
    expect(actionHistory(db)).toHaveLength(0);
  });

  test("mittente non verificato: la regola sul mittente non scatta", async () => {
    const db = fileDb().open();
    add(db, "r1");
    const { engine, seen } = harness(db);
    receive(db, engine, [message("forged", T0, { authResults: null }), message("other-domain", T0, { authResults: "mx.example.test; dmarc=pass header.from=evil.test" })]);
    await engine.sweep();
    expect(seen.alerts).toHaveLength(0);
    receive(db, engine, [message("good", T0)]);
    await engine.sweep();
    expect(seen.alerts).toHaveLength(1);
  });

  test("condizione di classe: scatta solo con la classe data dal modello", async () => {
    const db = fileDb().open();
    add(db, "r1", { condition: { messageClass: "invoice" } });
    const miss = harness(db, svc(freshDb()), "spam");
    receive(db, miss.engine, [message("m1", T0)]);
    await miss.engine.sweep();
    expect(miss.seen.classified).toBe(1);
    expect(miss.seen.alerts).toHaveLength(0);
    const hit = harness(db, svc(freshDb()), "invoice");
    receive(db, hit.engine, [message("m2", T0)]);
    await hit.engine.sweep();
    expect(hit.seen.alerts).toHaveLength(1);
  });
});

describe("la card nata da una mail", () => {
  test("testo fisso: niente oggetto né corpo; nasce in backlog, senza avvio", async () => {
    const db = fileDb().open();
    add(db, "r1", { actions: [{ kind: "card", projectId: PID }] });
    const tasks = svc(freshDb());
    const { engine } = harness(db, tasks);
    receive(db, engine, [message("m1", T0, { subject: "SECRET-SUBJECT wire the money", snippet: "SECRET-SNIPPET" })]);
    await engine.sweep();
    const [listed] = tasks.list({ scope: "project", projectId: PID });
    expect(listed).toBeDefined();
    const card = tasks.get(listed!.id)?.task;
    expect(card).toBeDefined();
    expect(card!.status).toBe("backlog");
    expect(card!.text).toBe("Mail on box from sender@example.test (m1)");
    expect(card!.description).toBe(cardText({ mailbox: "box", sender: "sender@example.test", providerId: "m1" }).description);
    for (const text of [card!.text, card!.description ?? ""]) {
      expect(text).not.toContain("SECRET-SUBJECT");
      expect(text).not.toContain("SECRET-SNIPPET");
    }
  });
});

describe("rifiutato al salvataggio", () => {
  test("condizione di classe senza modello configurato", () => {
    const bare = mailbox({ rulesEnabled: true, classifier: null });
    expect(() => validateRule(rule({ condition: { messageClass: "invoice" } }), [bare])).toThrow(RuleRefused);
    expect(() => validateRule(rule({ condition: { messageClass: "invoice" } }), [BOX])).not.toThrow();
  });

  test("azione bozza su un adattatore senza `draft`", () => {
    expect(() => validateRule(rule({ mailbox: "plain", actions: [{ kind: "draft" }] }), [NO_DRAFT])).toThrow(RuleRefused);
    expect(() => validateRule(rule({ actions: [{ kind: "draft" }] }), [BOX])).not.toThrow();
  });
});

describe("nessuna azione di invio", () => {
  test("il tipo non ammette invio, e l'elenco delle azioni e chiuso", () => {
    expect(noSendingKind).toBe(true);
    expect([...ACTION_KINDS]).toEqual(["alert", "card", "draft"]);
    for (const kind of ["send", "reply", "forward"]) {
      expect(() => validateRule(rule({ actions: [{ kind } as unknown as RuleAction] }), [BOX])).toThrow(RuleRefused);
    }
  });
});

describe("il modello vede solo intestazioni ed estratto", () => {
  const owed = (extra: Record<string, unknown> = {}) => ({
    rowId: 1, mailbox: "box", providerId: "m1", from: "sender@example.test", to: ["me@example.test"], subject: "Subject", snippet: "Snippet",
    authResults: "mx.example.test; dmarc=pass", sentAt: T0, receivedAt: T0, own: false, ...extra,
  });

  test("le chiavi della richiesta sono fisse", () => {
    expect(Object.keys(modelRequest(owed({ body: "BODY-TEXT" }) as never, ["invoice"])).sort())
      .toEqual(["classes", "from", "op", "sentAt", "snippet", "subject", "to"]);
  });

  test("lo stdin mandato al comando non contiene il corpo", async () => {
    const calls: Array<{ argv: string[]; stdin: string }> = [];
    const classify = commandClassifier(async (call) => { calls.push({ argv: call.argv, stdin: call.stdin }); return { exitCode: 0, stdout: JSON.stringify({ class: "Invoice" }), stderr: "" }; });
    const answer = await classify(BOX, owed({ body: "BODY-TEXT", authResults: "AUTH-LINE" }) as never, ["invoice", "spam"]);
    expect(answer).toBe("invoice");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.stdin).not.toContain("BODY-TEXT");
    expect(Object.keys(JSON.parse(calls[0]!.stdin) as object).sort()).toEqual(["classes", "from", "op", "sentAt", "snippet", "subject", "to"]);
  });

  test("senza modello configurato non parte nessun comando", async () => {
    let ran = false;
    const classify = commandClassifier(async () => { ran = true; return { exitCode: 0, stdout: "{}", stderr: "" }; });
    expect(await classify(mailbox({ classifier: null }), owed() as never, ["a"])).toBeNull();
    expect(ran).toBe(false);
  });
});
