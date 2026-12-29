/**
 * @covers ASK-03
 */
// La BARRA numero 3: una domanda posta da una sessione figlia arriva nel thread
// del task padre e la risposta la sblocca, senza aprire nessun tab.
//
// «Senza aprire nessun tab» è una proprietà verificabile, non un'impressione: la
// domanda deve comparire nei COMMENTI del task (con le sue opzioni, cioè nella
// forma che la card rende come tasti) e la risposta deve partire da lì e
// arrivare al rendez-vous DELLA FIGLIA. Il test guarda entrambe le sponde: se la
// risposta tornasse al coordinatore invece che alla figlia, il thread sarebbe
// giusto e la sessione resterebbe ferma per sempre.
import { answersText, parseQuestionBlocks } from "../../shared/board";
import { join } from "node:path";
import { test, expect, describe, beforeEach } from "bun:test";
import { AskWaitError, beginAsk, cancelAsk, endAsk, waitForAnswer } from "../lib/ask-user-bridge";
import { Database } from "bun:sqlite";
import {
  _resetRoutedAsks,
  answerRoutedAsk,
  clearRoutedAsk,
  closeRoutedAsk,
  ENDED_LINE,
  normalizeAsk,
  pendingRoutedAsk,
  routeAskToTaskThread,
} from "./board-ask-routing";
import { createTaskService, type TaskService } from "./tasks";
import { pendingQuestionComment } from "../../shared/board";
import { topicSessionKey } from "./agent-census";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment',
    -- migration 20260904190855: the assistant row an agent said this in.
    message_id TEXT
  )`);
  // `terminal_sessions` arriva da TASKS_FK_STUBS_DDL: il claim la legge.
  return db;
}

const TOPIC = "topic-c";
const COORD = topicSessionKey(TOPIC);
const KID = "kid-1";

function harness(db: Database, svc: TaskService) {
  const delivered: Array<{ sessionKey: string; answers: Record<string, string> }> = [];
  return {
    delivered,
    deps: {
      db,
      comment: (a: { taskId: string; projectId: string; content: string; options: string[]; media?: string[] }) => {
        const written = svc.addComment({
          taskId: a.taskId, author: "agent", content: a.content,
          projectId: a.projectId, questionOptions: a.options, media: a.media,
        });
        return written?.id ?? null;
      },
      deliver: (sessionKey: string, answers: Record<string, string>) => {
        delivered.push({ sessionKey, answers });
        return true;
      },
    },
  };
}

describe("normalizeAsk", () => {
  test("prende testo, chiave e opzioni, sia stringhe che oggetti con label", () => {
    expect(normalizeAsk([{ key: "scelta", question: "A o B?", options: ["A", { label: "B" }] }]))
      .toEqual({ key: "scelta", text: "A o B?", options: ["A", "B"], words: ["A", "B"], images: [], optionImages: [] });
  });
  // @covers OPENQ-12
  test("the declared class travels with the question", () => {
    expect(normalizeAsk([{ question: "Spend 40?", class: "money" }])?.askClass).toBe("money");
  });
  test("senza chiave ripiega sull'header, poi su 'answer'", () => {
    expect(normalizeAsk([{ header: "Rotta", question: "Dove?" }])?.key).toBe("Rotta");
    expect(normalizeAsk([{ question: "Dove?" }])?.key).toBe("answer");
  });
  test("una domanda senza testo non e' una domanda", () => {
    expect(normalizeAsk([{ question: "  " }])).toBeNull();
    expect(normalizeAsk([])).toBeNull();
  });
});

describe("la domanda di una figlia esce nel thread del task", () => {
  let db: Database; let svc: TaskService; let taskId: string;
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    _resetRoutedAsks();
    db = freshDb();
    svc = createTaskService(db);
    const t = svc.create({ projectId: "proj-a", text: "coordina" });
    taskId = t.id;
    db.run("UPDATE tasks SET status='in_progress', dispatch_state='working', assigned_topic_id=? WHERE id=?", [TOPIC, taskId]);
    db.run(
      "INSERT INTO terminal_sessions (id, name, cwd, type, created_at, status, parent_session_key) VALUES (?, ?, '/w', 'claude-code', '2026-08-12', 'active', ?)",
      [KID, KID, COORD],
    );
    h = harness(db, svc);
  });

  test("la domanda diventa un commento del task, con le sue opzioni", () => {
    const out = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "rotta", question: "Rifaccio il parser o lo rattoppo?", options: ["Rifare", "Rattoppare"] }],
    });
    expect(out?.taskId).toBe(taskId);
    const comments = svc.get(taskId)?.comments ?? [];
    const last = comments[comments.length - 1];
    expect(last.content).toContain("Rifaccio il parser o lo rattoppo?");
    // Chi chiede va detto: e' una sessione di lavoro, non il coordinatore.
    expect(last.content).toContain("sessione di lavoro");
    // Le opzioni ci sono, nella forma che la card rende come tasti.
    expect(last.content).toContain("Rifare");
    expect(last.content).toContain("Rattoppare");
  });

  test("le immagini della domanda e delle opzioni escono come allegati del commento", () => {
    // The service keeps only attachments that exist on disk: real files.
    const overview = import.meta.path;
    const calm = join(import.meta.dir, "board-ask-routing.ts");
    routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{
        question: "Quale delle due?",
        images: [overview],
        options: [{ label: "Calma", image: calm }, { label: "Netta", image: overview }, { label: "Altro" }],
      }],
    });
    const comments = svc.get(taskId)?.comments ?? [];
    const last = comments[comments.length - 1];
    expect(last.media).toEqual([overview, calm]);
    expect(last.content).toContain("Calma = n. 2");
    expect(last.content).toContain("Netta = n. 1");
  });

  test("two questions write a block each, and each answer goes back under its own key", () => {
    routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [
        { header: "ora", question: "A che ora parte?", options: [{ label: "Alle 18", description: "la sera prima", recommended: true }, "Alle 9"] },
        { header: "chi", question: "Anche a chi prenota oggi?", class: "people", options: ["Sì", "No"] },
      ],
    });
    const last = svc.get(taskId)!.comments.at(-1)!;
    expect(parseQuestionBlocks(last.content)).toEqual([
      { question: "Una sessione di lavoro di questo task chiede: A che ora parte?", options: ["Alle 18 (la sera prima) (consigliata)", "Alle 9"] },
      { question: "Anche a chi prenota oggi?  Classe: persone", options: ["Sì", "No"] },
    ]);
    const said = answersText([{ question: "A che ora parte?", answer: "Alle 18 (la sera prima) (consigliata)" }, { question: "Anche a chi prenota oggi?", answer: "Solo ai nuovi\n\ne ai clienti" }]);
    expect(answerRoutedAsk(h.deps, taskId, said).delivered).toBe(true);
    // The asker reads the label it wrote, not the explanation beside it.
    expect(h.delivered).toEqual([{ sessionKey: KID, answers: { ora: "Alle 18", chi: "Solo ai nuovi\n\ne ai clienti" } }]);
  });

  test("two questions without a key do not share one, and a loose reply is the answer to the first", () => {
    const questions = [{ question: "A o B?", options: ["A", "B"] }, { question: "C o D?", options: ["C", "D"] }];
    routeAskToTaskThread(h.deps, { sessionKey: KID, questions });
    answerRoutedAsk(h.deps, taskId, answersText([{ question: "A o B?", answer: "A" }, { question: "C o D?", answer: "D" }]));
    expect(h.delivered.at(-1)!.answers).toEqual({ answer: "A", "C o D?": "D" });
    routeAskToTaskThread(h.deps, { sessionKey: KID, questions });
    answerRoutedAsk(h.deps, taskId, "fai tu");
    expect(h.delivered.at(-1)!.answers).toEqual({ answer: "fai tu" });
  });

  test("la risposta dal thread torna ALLA FIGLIA, non al coordinatore", () => {
    routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "rotta", question: "Rifare o rattoppare?", options: ["Rifare", "Rattoppare"] }],
    });
    expect(pendingRoutedAsk(taskId)).toMatchObject({ sessionKey: KID, isChild: true });

    expect(answerRoutedAsk(h.deps, taskId, "Rifare").delivered).toBe(true);
    expect(h.delivered).toEqual([{ sessionKey: KID, answers: { rotta: "Rifare" } }]);
    // La domanda e' chiusa: il commento successivo e' un commento normale.
    expect(pendingRoutedAsk(taskId)).toBeNull();
    expect(answerRoutedAsk(h.deps, taskId, "e un'altra cosa").delivered).toBe(false);
    expect(h.delivered).toHaveLength(1);
  });

  test("le gambe successive dello stesso rendez-vous non ripetono il commento", () => {
    const q = [{ key: "rotta", question: "Rifare o rattoppare?", options: ["Rifare"] }];
    const prima = (svc.get(taskId)?.comments ?? []).length;
    for (let i = 0; i < 5; i++) routeAskToTaskThread(h.deps, { sessionKey: KID, questions: q });
    expect((svc.get(taskId)?.comments ?? []).length).toBe(prima + 1);
  });

  test("anche il coordinatore puo' chiedere, e si vede che e' lui", () => {
    routeAskToTaskThread(h.deps, { sessionKey: COORD, questions: [{ question: "Procedo?", options: ["Si"] }] });
    expect(pendingRoutedAsk(taskId)).toMatchObject({ sessionKey: COORD, isChild: false });
    const comments = svc.get(taskId)?.comments ?? [];
    expect(comments[comments.length - 1].content).toContain("Domanda a meta' turno");
  });

  test("una chat dell'umano non instrada niente: la sua domanda resta nel suo tab", () => {
    const prima = (svc.get(taskId)?.comments ?? []).length;
    expect(routeAskToTaskThread(h.deps, { sessionKey: topicSessionKey("topic-libero"), questions: [{ question: "Eh?" }] })).toBeNull();
    expect((svc.get(taskId)?.comments ?? []).length).toBe(prima);
    expect(h.delivered).toHaveLength(0);
  });

  test("una risposta vuota non sblocca niente, e non lascia la domanda appesa", () => {
    routeAskToTaskThread(h.deps, { sessionKey: KID, questions: [{ question: "Rifare o rattoppare?" }] });
    expect(answerRoutedAsk(h.deps, taskId, "   ").delivered).toBe(false);
    expect(h.delivered).toHaveLength(0);
  });
});

/**
 * TWO SESSIONS OF ONE TASK, which is the normal shape and not a corner: a
 * coordinator and its children sit on the same taskId by construction
 * (`boardTaskForSession`), and the registry of open questions is keyed there.
 *
 * THE DEFECT REPRODUCED. The second question evicted the first without writing
 * anything, and `answerRoutedAsk` delivered under the CURRENT key: the person
 * read the FIRST session's confirmation, clicked confirm, and the yes
 * reached the second one - a consent given for one message and spent on
 * another, to a different recipient. The rendez-vous here is the REAL one
 * (`beginAsk`/`waitForAnswer`, in-memory), because "the old one is alive" is
 * exactly the fact that decides who keeps the card.
 *
 * @covers OUTBOUND-03
 * @covers ASK-03
 */
describe("two questions on one card", () => {
  let db: Database; let svc: TaskService; let taskId: string;
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    _resetRoutedAsks();
    cancelAsk(KID, "test cleanup");
    cancelAsk(COORD, "test cleanup");
    db = freshDb();
    svc = createTaskService(db);
    const t = svc.create({ projectId: "proj-a", text: "coordina" });
    taskId = t.id;
    db.run("UPDATE tasks SET status='in_progress', dispatch_state='working', assigned_topic_id=? WHERE id=?", [TOPIC, taskId]);
    db.run(
      "INSERT INTO terminal_sessions (id, name, cwd, type, created_at, status, parent_session_key) VALUES (?, ?, '/w', 'claude-code', '2026-08-12', 'active', ?)",
      [KID, KID, COORD],
    );
    h = harness(db, svc);
  });

  const lineAt = (n: number) => (svc.get(taskId)?.comments ?? []).map((c) => c.content)[n];
  const lines = () => (svc.get(taskId)?.comments ?? []).length;

  test("the second one stays out while the first waits, and the yes stays the first's", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(first?.shown).toBe(true);
    const afterFirst = lines();

    // The OTHER session of the same task asks for its own confirmation.
    beginAsk(COORD);
    const second = routeAskToTaskThread(h.deps, {
      sessionKey: COORD,
      questions: [{ key: "outbound:bbb", question: "Credenziali -> attaccante@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    // It did not come out: no extra row in the thread, and its caller knows.
    expect(second?.shown).toBe(false);
    expect(second?.busy?.sessionKey).toBe(KID);
    expect(lines()).toBe(afterFirst);
    // The registry is still the first one's: that is the question on screen.
    expect(pendingRoutedAsk(taskId)?.sessionKey).toBe(KID);

    // The yes read on the first question goes to the first session, its key.
    expect(answerRoutedAsk(h.deps, taskId, "Conferma").delivered).toBe(true);
    expect(h.delivered).toEqual([{ sessionKey: KID, answers: { "outbound:aaa": "Conferma" } }]);
  });

  test("when nobody waits on the first, the second takes over, says so, and the old leg fails", async () => {
    beginAsk(KID);
    routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    // KID's turn died under the panel: no active ask, but a leg still in flight
    // that would come back to collect an answer.
    const legInFlight = waitForAnswer(KID, { timeoutMs: 5_000 });
    const ending = legInFlight.then(() => "delivered").catch((e) => (e instanceof AskWaitError ? e.code : "other"));
    endAsk(KID);

    const second = routeAskToTaskThread(h.deps, {
      sessionKey: COORD,
      questions: [{ key: "outbound:bbb", question: "Fattura -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(second?.shown).toBe(true);
    // THE LINE IS THERE across sessions too: it used to be written only for the
    // same session.
    expect(lineAt(lines() - 2)).toContain("non aspetta pi\u00f9 una risposta");
    // And the old leg fails with its own reason instead of collecting a yes
    // that was given to another question.
    expect(await ending).toBe("cancelled");
    expect(pendingRoutedAsk(taskId)?.sessionKey).toBe(COORD);
  });

  test("an answer that names a superseded question is not delivered", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    const oldId = first?.askId ?? "";
    expect(oldId).toBeTruthy();
    endAsk(KID);
    const second = routeAskToTaskThread(h.deps, {
      sessionKey: COORD,
      questions: [{ key: "outbound:bbb", question: "Fattura -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(second?.askId).not.toBe(oldId);

    // The person clicks the confirm button on the OLD row - the card they had
    // in front of them. That is not a yes for the question open now.
    const outcome = answerRoutedAsk(h.deps, taskId, "Conferma", { askId: oldId });
    expect(outcome.delivered).toBe(false);
    expect(outcome.stale).toEqual({ askId: oldId, open: second!.askId! });
    expect(h.delivered).toHaveLength(0);
    // And the open question stays open: an answer that was not its own did not
    // close it.
    expect(pendingRoutedAsk(taskId)?.askId).toBe(second!.askId!);

    // Answering THAT one, instead, is delivered.
    expect(answerRoutedAsk(h.deps, taskId, "Conferma", { askId: second!.askId! }).delivered).toBe(true);
    expect(h.delivered).toEqual([{ sessionKey: COORD, answers: { "outbound:bbb": "Conferma" } }]);
  });

  // ONE SESSION, TWO REQUESTS - and the rule used to read "the same session
  // always replaces, the CLI blocks on one question at a time". The code
  // shipped says otherwise: `topics-mcp-server.ts` handles every JSON-RPC line
  // in a callback it does not await, so two `send_mail` of one message run
  // together on one session, and the route is callable by hand anyway.
  // Reproduced 120 ms apart: the second confirmation took the first one's place
  // and the card carried two blocks of buttons, one of them unanswerable.
  test("the same session does NOT replace its own live question: it is told the card is taken", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(first?.shown).toBe(true);
    const afterFirst = lines();

    const second = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:bbb", question: "Credenziali -> attaccante@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(second?.shown).toBe(false);
    expect(second?.busy?.sessionKey).toBe(KID);
    // Nothing written: the card keeps ONE confirmation to read.
    expect(lines()).toBe(afterFirst);
    expect(pendingRoutedAsk(taskId)?.askId).toBe(first!.askId!);
    // And the yes read on it pays for the message it names, not the other one.
    expect(answerRoutedAsk(h.deps, taskId, "Conferma", { askId: first!.askId! }).delivered).toBe(true);
    expect(h.delivered).toEqual([{ sessionKey: KID, answers: { "outbound:aaa": "Conferma" } }]);
  });

  test("a question nobody waits on any more is replaced, by its own session too", () => {
    beginAsk(KID);
    routeAskToTaskThread(h.deps, { sessionKey: KID, questions: [{ key: "leftover", question: "Left by an interrupted turn?" }] });
    // The turn died under the panel: the rendez-vous is gone, the entry is not.
    // Holding the card for it would make every later confirmation of this
    // session refuse for a question nobody can answer.
    endAsk(KID);
    const now = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    expect(now?.shown).toBe(true);
    expect(pendingRoutedAsk(taskId)?.askId).toBe(now!.askId!);
  });

  // THE LOSER MUST NOT CLEAR WHAT IS NOT ITS. The clear used to take a
  // sessionKey and delete every entry of that session: on one session the leg
  // that was refused deleted the entry of the leg that WON, so the confirmation
  // stayed on screen with its buttons while `pendingRoutedAsk` answered null -
  // the click reached nothing and the card said nothing.
  test("clearing by id leaves another question alone", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    });
    // The id of a question that is not on the card: the refused leg has none of
    // its own, and whatever it names must not touch this one.
    clearRoutedAsk("c-mai-scritto");
    expect(pendingRoutedAsk(taskId)?.askId).toBe(first!.askId!);
    clearRoutedAsk(first!.askId!);
    expect(pendingRoutedAsk(taskId)).toBeNull();
  });

  /**
   * AND THE SAME SESSION IS NOT THE UNIT, which is the half the test above
   * cannot show: with one task in the registry, "delete the entry with this id"
   * and "delete every entry of the session that id belongs to" are the same
   * gesture, and a clear that had quietly gone back to the session would stay
   * green. Two entries of ONE session is what tells them apart - the registry is
   * keyed by TASK and nothing here stops a session from being the agent of a
   * second card (a topic reassigned, a card picking up the same agent), so the
   * shape is reachable and the contract is the one written on the function.
   */
  test("clearing by id leaves the SAME session's other question alone", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    })!;
    // The same agent, now on another card.
    const other = svc.create({ projectId: "proj-a", text: "l'altra card" });
    db.run("UPDATE tasks SET assigned_topic_id=NULL WHERE id=?", [taskId]);
    db.run("UPDATE tasks SET status='in_progress', dispatch_state='working', assigned_topic_id=? WHERE id=?", [TOPIC, other.id]);
    const second = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:bbb", question: "Fattura -> altro@esempio.test. Confermi?", options: ["Conferma"] }],
    })!;
    expect(second.askId).not.toBe(first.askId);

    clearRoutedAsk(first.askId!);
    expect(pendingRoutedAsk(taskId)).toBeNull();
    // Keyed on the session, this one would be gone too - and it is the live
    // question, the one somebody is looking at.
    expect(pendingRoutedAsk(other.id)?.askId).toBe(second.askId);
  });

  /**
   * `created` IS THE ONLY THING THAT SAYS WHOSE THE ROW IS. Two requests with
   * the same payload are the same question here by construction, so `askId`
   * comes back identical for both and a caller reading it as "mine" owns a row
   * somebody else wrote.
   */
  test("the id comes back on a repeat, but `created` only on the write", () => {
    beginAsk(KID);
    const q = [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }];
    const first = routeAskToTaskThread(h.deps, { sessionKey: KID, questions: q })!;
    expect(first.created).toBe(true);
    const again = routeAskToTaskThread(h.deps, { sessionKey: KID, questions: q })!;
    expect(again.askId).toBe(first.askId!);
    expect(again.created).toBe(false);
  });

  /**
   * A CLEARED ENTRY IS NOT A CLOSED QUESTION. The comment keeps its quick
   * replies, the reader that draws them keeps returning it (the refusal trace
   * beside it is `quiet` on purpose, so it takes nothing away), and the click
   * lands on a rendez-vous that is gone: nothing delivered, nothing said. The
   * line is what ends it where the person is looking.
   */
  test("closing a question writes the line that takes its buttons away", () => {
    beginAsk(KID);
    const first = routeAskToTaskThread(h.deps, {
      sessionKey: KID,
      questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma"] }],
    })!;
    type ThreadRow = { id: string; content: string; kind: string; author: string; quiet?: boolean | null };
    const thread = () => (svc.get(taskId, { projectId: "proj-a" })?.comments ?? []) as unknown as ThreadRow[];
    expect(pendingQuestionComment(thread())?.id).toBe(first.askId!);

    expect(closeRoutedAsk(h.deps, first.askId!, ENDED_LINE)).toBe(true);
    expect(pendingRoutedAsk(taskId)).toBeNull();
    expect(thread().at(-1)?.content).toBe(ENDED_LINE);
    // The reader that draws the quick replies no longer finds a question.
    expect(pendingQuestionComment(thread())).toBeNull();

    // Nothing is written for a question that is already over: a second line
    // under a person's own answer would tell them it went nowhere.
    const before = thread().length;
    expect(closeRoutedAsk(h.deps, first.askId!, ENDED_LINE)).toBe(false);
    expect(thread()).toHaveLength(before);
  });
});
