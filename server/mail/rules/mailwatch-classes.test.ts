/**
 * The importance classes of the old mail watcher, as rules.
 * @covers MAIL-09
 */
import { describe, expect, test } from "bun:test";
import { freshDb, svc } from "../../services/tasks-test-db";
import { mailbox, message, withFileDatabases } from "../inbox/inbox-test-support";
import { commitRound } from "../inbox/store";
import type { InboxAlert } from "../inbox/inbox";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import { createMailRules } from "./engine";
import { MAILWATCH_CLASSES, classRuleId, seedMailwatchClasses } from "./mailwatch-classes";
import { actionHistory, listRules } from "./store";

const T0 = "2026-11-29T10:00:00.000Z";
const NOW = new Date(T0);
const BOX: Mailbox = mailbox({ rulesEnabled: true, classifier: { argv: ["/bin/model"], env: {} } });
const fileDb = withFileDatabases();

describe("classi di mailwatch come regole", () => {
  test("il seme crea una regola alert per classe, una volta sola", () => {
    const db = fileDb().open();
    expect(seedMailwatchClasses(db, BOX, NOW)).toHaveLength(MAILWATCH_CLASSES.length);
    expect(seedMailwatchClasses(db, BOX, NOW)).toEqual([]);
    const rules = listRules(db, "box");
    expect(rules.map((r) => r.id)).toEqual(MAILWATCH_CLASSES.map((c) => classRuleId("box", c)));
    expect(rules.every((r) => r.actions.length === 1 && r.actions[0]!.kind === "alert" && !r.stop)).toBe(true);
  });

  test("senza modello o con le regole spente non si semina niente", () => {
    const db = fileDb().open();
    expect(seedMailwatchClasses(db, mailbox({ rulesEnabled: true, classifier: null }), NOW)).toEqual([]);
    expect(seedMailwatchClasses(db, mailbox({ rulesEnabled: false, classifier: BOX.classifier }), NOW)).toEqual([]);
  });

  for (const cls of MAILWATCH_CLASSES) {
    test(`una mail classificata «${cls}» avvisa una volta, solo la sua regola`, async () => {
      const db = fileDb().open();
      seedMailwatchClasses(db, BOX, NOW);
      const alerts: InboxAlert[] = [];
      const engine = createMailRules({
        db, mailboxes: () => [BOX], svc: svc(freshDb()), now: () => NOW,
        classify: async () => cls, alert: (a) => { alerts.push(a); return "sent"; }, draft: async () => "d",
      });
      commitRound(db, { mailbox: "box", messages: [message("m1", T0)], cursor: null, now: NOW, isOwn: () => false, onStored: (rows) => engine.onStored(BOX, rows as never[]) });
      await engine.sweep();
      await engine.sweep();
      expect(alerts).toHaveLength(1);
      expect(actionHistory(db).map((row) => `${row.ruleId}:${row.status}`)).toEqual([`${classRuleId("box", cls)}:done`]);
    });
  }

  test("classi non offerte: il classificatore riceve solo le classi seminate, quindi le altre non avvisano", async () => {
    const db = fileDb().open();
    seedMailwatchClasses(db, BOX, NOW);
    for (const cls of ["confirmation", "resource", "offer", "application"]) {
      const alerts: InboxAlert[] = [];
      const offered: string[][] = [];
      const engine = createMailRules({
        db, mailboxes: () => [BOX], svc: svc(freshDb()), now: () => NOW,
        // Like the real classifier: it can only answer with one of the classes it was offered.
        classify: async (_box, _message, classes) => { offered.push(classes); return classes.includes(cls) ? cls : null; },
        alert: (a) => { alerts.push(a); return "sent"; }, draft: async () => "d",
      });
      commitRound(db, { mailbox: "box", messages: [message(`m-${cls}`, T0)], cursor: null, now: NOW, isOwn: () => false, onStored: (rows) => engine.onStored(BOX, rows as never[]) });
      await engine.sweep();
      expect(offered).toEqual([[...MAILWATCH_CLASSES]]);
      expect(alerts).toHaveLength(0);
    }
  });

  test("una classe fuori elenco non avvisa", async () => {
    const db = fileDb().open();
    seedMailwatchClasses(db, BOX, NOW);
    const alerts: InboxAlert[] = [];
    const engine = createMailRules({
      db, mailboxes: () => [BOX], svc: svc(freshDb()), now: () => NOW,
      classify: async () => null, alert: (a) => { alerts.push(a); return "sent"; }, draft: async () => "d",
    });
    commitRound(db, { mailbox: "box", messages: [message("m1", T0)], cursor: null, now: NOW, isOwn: () => false, onStored: (rows) => engine.onStored(BOX, rows as never[]) });
    await engine.sweep();
    expect(alerts).toHaveLength(0);
  });

  const run = async (patch: Partial<ReturnType<typeof message>>, answer: string | null, setup?: (db: ReturnType<ReturnType<typeof fileDb>["open"]>) => void) => {
    const db = fileDb().open();
    seedMailwatchClasses(db, BOX, NOW);
    setup?.(db);
    const alerts: InboxAlert[] = [];
    const asked: unknown[] = [];
    const engine = createMailRules({
      db, mailboxes: () => [BOX], svc: svc(freshDb()), now: () => NOW,
      classify: async (_b, m) => { asked.push(m.subject); return answer; }, alert: (a) => { alerts.push(a); return "sent"; }, draft: async () => "d",
    });
    commitRound(db, { mailbox: "box", messages: [message("m1", T0, patch)], cursor: null, now: NOW, isOwn: () => false, onStored: (rows) => engine.onStored(BOX, rows as never[]) });
    await engine.sweep();
    return { alerts, asked };
  };

  test("sospetta: l'avviso porta il testo di allarme in testa", async () => {
    const { alerts } = await run({}, "suspicious");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toContain("SUSPICIOUS, do not open links or attachments");
  });

  test("sospetta in risposta a una mail del proprietario: avviso normale, senza allarme", async () => {
    const db = fileDb().open();
    seedMailwatchClasses(db, BOX, NOW);
    commitRound(db, { mailbox: "box", messages: [message("mine", T0, { messageId: "<mine@example.test>" })], cursor: null, now: NOW, isOwn: () => true });
    const alerts: InboxAlert[] = [];
    const engine = createMailRules({
      db, mailboxes: () => [BOX], svc: svc(freshDb()), now: () => NOW,
      classify: async () => "suspicious", alert: (a) => { alerts.push(a); return "sent"; }, draft: async () => "d",
    });
    commitRound(db, { mailbox: "box", messages: [message("re", T0, { inReplyTo: "<mine@example.test>" })], cursor: null, now: NOW, isOwn: () => false, onStored: (rows) => engine.onStored(BOX, rows as never[]) });
    await engine.sweep();
    expect(alerts.map((a) => a.title)).toEqual(["Mail on box: Class: important"]);
  });

  test("conferma dubbia e registrazione inattesa avvisano", async () => {
    for (const cls of ["confirmation_doubt", "unexpected_registration"]) expect((await run({}, cls)).alerts).toHaveLength(1);
  });

  test("prefiltro: un no-reply non arriva al modello, uno critico sì", async () => {
    const quiet = await run({ from: "no-reply@vendor.test" }, "important");
    expect(quiet.asked).toEqual([]);
    expect(quiet.alerts).toHaveLength(0);
    const critical = await run({ from: "no-reply@vendor.test", subject: "Your quota was exceeded" }, "important");
    expect(critical.asked).toHaveLength(1);
    expect(critical.alerts).toHaveLength(1);
  });
});
