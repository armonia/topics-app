// board-ask-routing.ts — una domanda posta DENTRO un task esce nel THREAD del task.
//
// IL DIFETTO CHE CHIUDE. Un agente che chiede a metà turno (`ask_user_question`,
// o una figlia che si ferma su un bivio) si SEGNALA sulla card: chip
// `needs_input`, badge «aspetta te». Ma il pannello con la domanda vive nel tab
// della sessione, quindi per RISPONDERE bisogna aprire quel tab. Sulla board si
// vede che qualcuno aspetta e non si vede cosa vuole: il posto dove si guarda e
// il posto dove si risponde sono due, e il secondo lo si trova solo se si sa
// che esiste. Col modello del coordinatore diventa peggio, perché la sessione
// che si ferma può essere una FIGLIA, e il suo tab non lo apre mai nessuno.
//
// COSA FA. Quando una sessione che appartiene a un task apre una domanda, la
// domanda viene scritta nel thread del task come commento con `options` — cioè
// nella forma che la card già rende come tasti di risposta rapida. Quando una
// persona risponde da lì, la risposta torna al rendez-vous della sessione che
// aveva chiesto (`deliverAnswer`), e quella riparte. Nessun tab da aprire, e la
// domanda resta scritta nel thread accanto alla decisione che ha prodotto.
//
// PERCHÉ UN MODULO E NON DUE RIGHE ALLE DUE ROTTE. I due lati del giro stanno
// in due file lontani (la gamba dell'attesa in `routes/permission.ts`, il
// commento umano in `routes/tasks.ts`) e devono concordare su una cosa sola: il
// registro di chi sta aspettando. Un registro tenuto da una delle due rotte
// sarebbe un accoppiamento nascosto fra loro; qui è il perno dichiarato, e si
// prova senza alzare un server.

import { parsePersonAskClass, type PersonAskClass } from "../../shared/ask-class";
import { questionBlock, readAnswersText } from "../../shared/board";
import { askImagePath } from "../../shared/ask-images";
import type { Database } from "bun:sqlite";
import { cancelAsk, hasPendingAsk } from "../lib/ask-user-bridge";
import { boardTaskForSession } from "./agent-census";

/** Una domanda in attesa di risposta dal thread di un task. */
interface RoutedAsk {
  /** Its turn was closed (`releaseRoutedAsks`): nobody waits for the reply. */
  askerGone?: boolean;
  /**
   * THE ID OF THIS QUESTION, and it is the thread row that carries it.
   *
   * Not a counter of our own: whoever answers CLICKS a comment, so the only id
   * both sides can NAME is that comment's. The card sends it back (`answerTo`)
   * and `answerRoutedAsk` compares the two: a yes read on a question that is no
   * longer the open one does not count as a yes.
   */
  askId: string;
  sessionKey: string;
  /** The card the row lives on: `closeRoutedAsk` writes its line in there. */
  projectId: string;
  /** La chiave con cui il chiamante si aspetta la risposta (`answers[key]`). */
  questionKey: string;
  /** The text already in the thread: two legs of one ask repeat it verbatim. */
  text: string;
  /** Le etichette offerte, per riconoscere una risposta che è una scelta. */
  options: string[];
  /** Every question of the ask, the first included: its key, and what its buttons say next to the label they stand for. */
  asked: Array<{ key: string; words: string[]; labels: string[] }>;
  /** Chi ha chiesto: il coordinatore stesso o una sua figlia. */
  isChild: boolean;
  askedAt: number;
  /**
   * The last time the OWNER came back for this question, and the only thing
   * that says it is still somebody's. Both roads into this module poll: the
   * bridge and the send gate call `routeAskToTaskThread` again on every leg
   * with the same question, so an owner that is still waiting touches its entry
   * every leg, and one that is gone stops touching it. See `OWNER_HEARTBEAT_MS`.
   */
  touchedAt: number;
}

/**
 * How long the card is held for an owner that has stopped coming back.
 *
 * NOT A TTL ON THE QUESTION. A question ends because somebody answers it or
 * because it is replaced, never because a clock ran out - that rule lives in
 * `ask-user-bridge.ts` and this does not touch it. What expires here is the
 * CLAIM on the card of a request whose legs have stopped arriving: the legs are
 * the heartbeat, and the route clamps one to 60 s at most, so two of them with
 * nothing in between means nobody is polling for that question any more.
 *
 * WHY IT IS NOT ENOUGH TO ASK `hasPendingAsk(sessionKey)`, which is what the
 * whole test used to be. The rendez-vous is keyed by SESSION and a session
 * holds exactly one, while two requests of one session exist by construction:
 * `topics-mcp-server.ts` handles every JSON-RPC line in a callback it does not
 * await, so two `send_mail` of one message run together on one session. That
 * predicate therefore answers "this session has A question open" and cannot
 * tell WHICH - and read as "this question is still live" it let a second
 * confirmation replace a live one, leaving the card with two blocks of buttons.
 * Reproduced, 120 ms apart, on one session.
 *
 * AND WHY THE HEARTBEAT IS NOT ENOUGH EITHER, which is the other half. A
 * question can be abandoned with its entry freshly written - a turn interrupted
 * a second after asking - and holding the card for two minutes for a question
 * nobody is waiting on would make every confirmation in that window refuse for
 * no reason. So the two are read TOGETHER: somebody is still polling for it AND
 * the session it belongs to still has a rendez-vous open. Either one false and
 * the card is free.
 */
const OWNER_HEARTBEAT_MS = 120_000;

/**
 * taskId -> the open question. ONE per task, and not as a simplification: the
 * card draws a single quick-reply block, so two questions at once would be two
 * rows of buttons piled on the same line.
 *
 * WHO REPLACES WHOM, and why the session is not part of the answer. This
 * registry is keyed by TASK, and two questions on one task arrive in two shapes
 * that are both normal: two SESSIONS (a coordinator and its children map onto
 * the same taskId on purpose) and two REQUESTS of ONE session (the MCP bridge
 * does not await the handler of a JSON-RPC line, so two `send_mail` of one
 * message run together). While a second question evicted the first without
 * looking, two open send confirmations collapsed into ONE block of buttons and
 * `answerRoutedAsk` delivered under the CURRENT key: the person read the first
 * message on screen, answered with the confirm button, and a different message
 * left for a different recipient. Reproduced across sessions, then reproduced
 * again 120 ms apart on ONE session, which is why "the same session always
 * replaces" is gone:
 *
 *   - THE SAME QUESTION, whoever repeats it -> nothing is written, the entry is
 *     touched and the caller is told it is on screen. The legs of one request
 *     are the same panel, not new questions.
 *   - ANOTHER QUESTION while the one on the card still has an owner polling ->
 *     it does NOT come out and its caller gets `busy`. Two open questions on
 *     one card are the defect, not the case to handle, and the session of
 *     whoever asks does not change that.
 *   - ANOTHER QUESTION and the one on the card has no owner left (its session
 *     has no rendez-vous open any more, or nobody has come back for it in
 *     `OWNER_HEARTBEAT_MS` - an interrupted turn, a tool that ran out of legs)
 *     -> it is replaced, with a line of its own in the thread and a `cancelAsk`
 *     on the session that lost the card, so a straggler leg fails with its own
 *     reason instead of collecting the yes given to another question.
 */
const routed = new Map<string, RoutedAsk>();

/** The line that closes a replaced question: the text changes, and says so. */
const SUPERSEDED_LINE =
  "La domanda qui sopra non aspetta più una risposta: la sostituisce quella qui sotto.";

/** Why a session that lost the card must not collect a yes any more. */
const SUPERSEDED_CANCEL =
  "the question was replaced on the card: nobody was waiting on it any more";

export interface AskRoutingDeps {
  db: Database;
  /**
   * Writes the comment in the thread and returns its ID; `null` when it could
   * not.
   *
   * THE ID IS NOT A LUXURY: it is what the card sends back when a person clicks
   * a quick reply, and it is the only way to know WHICH question they answered.
   * While this returned a boolean, the registry only knew that ONE question was
   * open, and the yes always went to the latest entry.
   */
  comment: (args: { taskId: string; projectId: string; content: string; options: string[]; sessionKey?: string; media?: string[] }) => string | null;
  /** Consegna la risposta al rendez-vous della sessione che aspetta. */
  deliver: (sessionKey: string, answers: Record<string, string>) => boolean;
}

/** Una domanda come la porta il bridge: testo + opzioni, la chiave è la sua id. */
export interface AskQuestion {
  key?: unknown;
  header?: unknown;
  question?: unknown;
  class?: unknown;
  options?: unknown;
  images?: unknown;
}

/** The class as the card's thread prints it, in the language of the lines around it. */
const CLASS_LABELS: Record<PersonAskClass, string> = {
  visual: "da vedere", money: "soldi", public: "pubblico", people: "persone", irreversible: "irreversibile", decision: "decisione", // allow-italian: thread text read by the person
};

/** Normalizza la prima domanda di un `ask_user_question` in testo + opzioni. */
export function normalizeAsk(questions: readonly AskQuestion[]): {
  key: string;
  text: string;
  askClass?: PersonAskClass;
  options: string[];
  /** The same options as the thread prints them: with their explanation, and the recommended one marked. */
  words: string[];
  /** Pictures of the question and of its options, as the agent wrote them. */
  images: string[];
  /** Which option carries which picture (1-based, in `images` order). */
  optionImages: Array<{ label: string; image: string }>;
} | null {
  const q = questions[0];
  if (!q) return null;
  const text = typeof q.question === "string" && q.question.trim() ? q.question.trim() : "";
  if (!text) return null;
  const key = typeof q.key === "string" && q.key ? q.key : typeof q.header === "string" && q.header ? q.header : "answer";
  const options = Array.isArray(q.options)
    ? q.options
        .map((o) => (typeof o === "string" ? o : (o as { label?: unknown })?.label))
        .filter((l): l is string => typeof l === "string" && !!l.trim())
        .map((l) => l.trim())
    : [];
  const words = Array.isArray(q.options)
    ? q.options.map(optionWords).filter((w) => w !== "")
    : [];
  const optionImages = Array.isArray(q.options)
    ? q.options.flatMap((o) => {
        const option = o as { label?: unknown; image?: unknown } | null;
        return option && typeof option.label === "string" && typeof option.image === "string" && option.image.trim()
          ? [{ label: option.label.trim(), image: option.image.trim() }]
          : [];
      })
    : [];
  const questionImages = Array.isArray(q.images)
    ? q.images.filter((i): i is string => typeof i === "string" && i.trim().length > 0).map((i) => i.trim())
    : [];
  const images = [...new Set([...questionImages, ...optionImages.map((o) => o.image)])];
  const askClass = parsePersonAskClass(q.class);
  return { key, text, ...(askClass ? { askClass } : {}), options, words, images, optionImages };
}

const RECOMMENDED_MARK = /\s*\((?:consigliat[oa]|recommended)\)\s*$/i; // allow-italian: the word agents write, matched by value

/** `Label (explanation) (consigliata)`: one line, so the block's layout holds. */ // allow-italian: the word the thread prints
function optionWords(raw: unknown): string {
  const o = (typeof raw === "string" ? { label: raw } : raw ?? {}) as { label?: unknown; description?: unknown; recommended?: unknown };
  const label = typeof o.label === "string" ? o.label.trim() : "";
  const why = typeof o.description === "string" ? o.description.replace(/`{3,}/g, "").replace(/\s+/g, " ").trim() : "";
  if (!label || (!why && o.recommended !== true)) return label;
  const marked = o.recommended === true || RECOMMENDED_MARK.test(label);
  return `${label.replace(RECOMMENDED_MARK, "")}${why ? ` (${why})` : ""}${marked ? " (consigliata)" : ""}`; // allow-italian: the word the thread prints
}

/** Where the question went, and whether it is REALLY there. */
export interface RoutedAskOutcome {
  taskId: string;
  projectId: string;
  /**
   * The question is in the thread: written just now, or written by an earlier
   * leg of the same rendez-vous.
   *
   * IT EXISTS BECAUSE THE RETURN VALUE USED TO LIE. Callers read it as "the
   * person was asked" - the outbound gate sets `asked = true` on it - while
   * this function also returned the task when it wrote NOTHING, i.e. whenever
   * the registry still held an entry for this session. One question left open
   * by an interrupted turn therefore made every later confirmation mute: the
   * POST answered `pending`, the card kept showing the old question, and the
   * tool burnt its 600 legs on a confirmation nobody could see.
   */
  shown: boolean;
  /**
   * The id an answer must carry to reach THIS question. Present when `shown`,
   * absent when there is no open question to name.
   */
  askId?: string;
  /**
   * THIS CALL WROTE THE ROW, as opposed to finding it already there.
   *
   * It exists because `askId` alone cannot say whose question it is. The branch
   * above hands the SAME id back to anyone repeating the same question - and
   * two `send_mail` of one message are the same question by construction, same
   * digest, same key, same text. A caller that read `askId` as "mine" therefore
   * owned an id another request had written, and its own clean-up deleted that
   * request's entry while it was still waiting (measured, 120 ms apart on one
   * session). A caller that must own what it clears reads THIS, and remembers
   * the id across its own legs itself.
   */
  created?: boolean;
  /**
   * THE CARD IS ALREADY TAKEN by a question somebody is still polling for, and
   * this one did not come out. It says nothing about WHOSE: the holder can be
   * another session or another request of this same one, and the card draws one
   * block of buttons either way. The caller decides what to do, and the two
   * right answers differ:
   *
   *   - `ask_user_question` (routes/permission.ts) WAITS ITS TURN. The bridge
   *     comes back through here every 25 seconds with the same question until
   *     somebody answers the first one: the turn is already parked on a person,
   *     so waiting loses nothing and costs no extra line in the thread.
   *   - a send confirmation (lib/outbound-gate.ts) REFUSES. Something
   *     irreversible must not sit queued in silence behind another question for
   *     hours: the agent gets a refusal it can report, and the person keeps ONE
   *     confirmation to read.
   */
  busy?: { sessionKey: string; askedAt: number };
}

/**
 * La domanda esce nel thread del task, se questa sessione ne ha uno.
 *
 * Restituisce il task su cui è uscita, o `null` quando la sessione non
 * appartiene a nessun task: una chat dell'umano continua a fare quello che ha
 * sempre fatto, cioè mostrare il pannello nel suo tab e basta.
 *
 * WHO REPLACES WHOM is written on `routed`, and in short: repeating the same
 * question touches it, a DIFFERENT question replaces it only when the one on
 * the card has no owner left, and otherwise this returns `busy`
 * without writing anything - whoever asks, including the session that asked
 * first. The replaced question is closed with a line of its own - a quick-reply
 * block whose text changes under the reader without a word is worse than
 * silence - and with a `cancelAsk`, because its send must fail with its own
 * trace instead of hanging.
 */
export function routeAskToTaskThread(
  deps: AskRoutingDeps,
  args: { sessionKey: string; questions: readonly AskQuestion[] },
): RoutedAskOutcome | null {
  const owner = boardTaskForSession(deps.db, args.sessionKey);
  if (!owner) return null;
  const all = args.questions.map((one) => normalizeAsk([one])).filter((one) => one !== null);
  const first = all[0];
  if (!first) return null;
  // One rendez-vous, so one row and one identity, however many questions it holds.
  const q = { ...first, text: all.map((one) => one.text).join("\n") };
  const asked = all.map((one, i) => ({
    // Two questions with no key of their own share the default one: the text tells them apart.
    key: all.findIndex((other) => other.key === one.key) === i ? one.key : one.text,
    words: one.words, labels: one.options,
  }));
  const open = routed.get(owner.taskId);
  const now = Date.now();
  // Già instradata. Il rendez-vous è a gambe corte: la stessa domanda ripassa
  // di qui ogni pochi secondi finché nessuno risponde, e senza questa riga
  // scriverebbe una copia per gamba.
  // Same question means same key AND same text: two questions in a row under
  // the default key would otherwise be one, and the second would never come out.
  // THIS LEG IS ALSO THE HEARTBEAT: coming back is what says the owner is still
  // waiting, and nothing else does.
  if (open && open.sessionKey === args.sessionKey && open.questionKey === q.key && open.text === q.text) {
    open.touchedAt = now;
    return { taskId: owner.taskId, projectId: owner.projectId, shown: true, askId: open.askId, created: false };
  }
  if (open) {
    // THE ONE ON THE CARD STILL HAS AN OWNER: the card stays its. No write, no
    // change to the registry - a `routed.set` here IS the defect, because the
    // yes the person is about to give to the question on screen would be
    // delivered to this one instead. Whose it is does not enter the test: a
    // second request of the SAME session is the case this missed, and it is the
    // one that put two confirmations on one card.
    if (now - open.touchedAt < OWNER_HEARTBEAT_MS && hasPendingAsk(open.sessionKey)) {
      return {
        taskId: owner.taskId,
        projectId: owner.projectId,
        shown: false,
        busy: { sessionKey: open.sessionKey, askedAt: open.askedAt },
      };
    }
    deps.comment({
      taskId: owner.taskId,
      projectId: owner.projectId,
      content: SUPERSEDED_LINE,
      options: [],
      // Anchored to WHO asked it, not to who replaces it: the line closes the
      // old question, and under the new session it would sit in the wrong
      // place. This branch used to exist for the same session only, so a
      // replacement across sessions left no line at all.
      sessionKey: open.sessionKey,
    });
    routed.delete(owner.taskId);
    // The other session's leftover must not collect a yes given to us: if it
    // comes back, it fails with its own reason. Not on the same session: the
    // rendez-vous is keyed by session, so there `cancelAsk` would cut the leg
    // this very question is about to wait on (`routes/permission.ts` opens it
    // before calling us) instead of a straggler.
    if (open.sessionKey !== args.sessionKey) cancelAsk(open.sessionKey, SUPERSEDED_CANCEL);
  }
  // Chi chiede va detto: «la sessione di lavoro chiede» e «il coordinatore
  // chiede» portano a due risposte diverse, e nel thread si vede solo il testo.
  const intro = owner.isChild ? "Una sessione di lavoro di questo task chiede:" : "Domanda a meta' turno:";
  // The pictures ride as attachments of the comment, and a line says which
  // option each one belongs to: the quick-reply buttons are text.
  const images = [...new Set(all.flatMap((one) => one.images))];
  const bodyOf = (one: (typeof all)[number], opening: string): string => {
    const pictures = one.optionImages.length
      ? `\n\nImmagini: ${one.optionImages.map((o) => `${o.label} = n. ${images.indexOf(o.image) + 1}`).join(", ")}`
      : "";
    return `${opening}${one.text}${pictures}${one.askClass ? `\n\nClasse: ${CLASS_LABELS[one.askClass]}` : ""}`;
  };
  const ok = deps.comment({
    taskId: owner.taskId,
    projectId: owner.projectId,
    // More than one question: a block each, written whole here. One alone keeps the thread's own writer.
    content: all.length > 1 ? all.map((one, i) => questionBlock(bodyOf(one, i ? "" : `${intro} `), one.words)).join("\n\n") : bodyOf(first, `${intro}\n\n`),
    options: all.length > 1 ? [] : first.words,
    ...(images.length ? { media: images.map(askImagePath) } : {}),
    // The session the question came from: the writer turns it into the anchor
    // of the assistant row that asked.
    sessionKey: args.sessionKey,
  });
  if (!ok) return { taskId: owner.taskId, projectId: owner.projectId, shown: false };
  routed.set(owner.taskId, {
    askId: ok,
    sessionKey: args.sessionKey,
    projectId: owner.projectId,
    questionKey: q.key,
    text: q.text,
    options: q.options,
    asked,
    isChild: owner.isChild,
    askedAt: now,
    touchedAt: now,
  });
  return { taskId: owner.taskId, projectId: owner.projectId, shown: true, askId: ok, created: true };
}

/** C'è una domanda instradata aperta su questo task? */
export function pendingRoutedAsk(taskId: string): { sessionKey: string; isChild: boolean; askId: string } | null {
  const r = routed.get(taskId);
  return r ? { sessionKey: r.sessionKey, isChild: r.isChild, askId: r.askId } : null;
}

/**
 * Is the open question a send/write confirmation (it offers the confirm word)? Its answer comes from the
 * interface: the board's comment route reads this before it lets a reply count as the yes.
 */
export function routedAskIsConfirmation(taskId: string): boolean {
  return routed.get(taskId)?.options.includes("Conferma") ?? false;
}

/** How an attempt to answer a routed question ended. */
export interface RoutedAnswer {
  /** The answer reached whoever was waiting. */
  delivered: boolean;
  /**
   * The answer NAMED another question: it was not delivered and nothing left.
   * The caller has to say so in the thread - the comment is already saved, and
   * without that line the person believes they confirmed.
   */
  stale?: { askId: string; open: string };
}

/**
 * A person answered in the thread: the answer goes back to whoever waited.
 *
 * `delivered` is true when somebody really was waiting and the answer reached
 * them. False without `stale` means "this comment is the answer to nothing",
 * and the caller must treat it as an ordinary comment: not an error, the case
 * almost every time.
 *
 * THE YES BELONGS TO THE QUESTION THE PERSON READ. `opts.askId` is the id of
 * the thread row they clicked: if it is not the one open now, the answer is NOT
 * delivered, because the question open now is a different one and handing it
 * over under its key is a yes given for one message and spent on another -
 * reproduced across two sessions of one task. With `askId` absent (a route that
 * does not send it, a comment written by hand) it is delivered to the open
 * question, which is the only one there can be: `routeAskToTaskThread` refuses
 * to open a second one while the first is alive.
 *
 * THE REGISTRY IS EMPTIED WHATEVER the delivery does. A rendez-vous that
 * expired while the comment travelled would otherwise leave an entry that turns
 * EVERY later comment into an attempt to answer a question that is gone. A
 * STALE answer empties nothing: the open question is not involved and stays
 * open.
 */
export function answerRoutedAsk(
  deps: AskRoutingDeps,
  taskId: string,
  text: string,
  opts: { askId?: string } = {},
): RoutedAnswer {
  const r = routed.get(taskId);
  if (!r) return { delivered: false };
  // Nobody waits any more: the reply is an ordinary comment, which reaches the card.
  if (r.askerGone) { routed.delete(taskId); return { delivered: false }; }
  const named = typeof opts.askId === "string" ? opts.askId.trim() : "";
  if (named && named !== r.askId) return { delivered: false, stale: { askId: named, open: r.askId } };
  routed.delete(taskId);
  const body = String(text ?? "").trim();
  if (!body) return { delivered: false };
  try {
    return { delivered: deps.deliver(r.sessionKey, answersOf(r, body)) };
  } catch {
    return { delivered: false };
  }
}

/** The reply, question by question. Whoever asked reads the labels it wrote, not the explanation beside them. */
function answersOf(r: RoutedAsk, body: string): Record<string, string> {
  const each = r.asked.length > 1 ? readAnswersText(body, r.asked.length) : null;
  const labelOf = (q: RoutedAsk["asked"][number], said: string) => q.labels[q.words.indexOf(said)] ?? said;
  if (!each) return { [r.questionKey]: r.asked[0] ? labelOf(r.asked[0], body) : body };
  return Object.fromEntries(r.asked.map((q, i) => [q.key, labelOf(q, each[i]!)]));
}

/**
 * The turn of this session was closed with its question still unanswered. The
 * thread keeps the question and its buttons; a reply must not be handed to the
 * rendez-vous, which would buffer it for a leg that never comes. A send
 * confirmation is dropped instead: it is answered from its register row.
 */
export function releaseRoutedAsks(sessionKey: string): void {
  for (const [taskId, r] of routed) {
    if (r.sessionKey !== sessionKey) continue;
    if (r.options.includes("Conferma")) routed.delete(taskId);
    else r.askerGone = true;
  }
}

/**
 * MY question is over (answered in the tab, cancelled, out of legs): drop it.
 *
 * WHAT IT GUARANTEES, exactly: an entry stored under a DIFFERENT askId is left
 * alone. That is all, and the rest used to be claimed here and was false. This
 * took a sessionKey once and deleted every entry of that session, which is
 * right only while a session can have one question in flight; it cannot, so the
 * key moved onto the question. But naming the id does NOT by itself stop a
 * request from clearing somebody else's question, because two requests can hold
 * the same id: `routeAskToTaskThread` hands the open entry's id back to anyone
 * repeating the same question, and two `send_mail` of one message repeat it by
 * construction. Measured, 120 ms apart on one session: the losing leg cleared
 * the id it had been handed and the winner's confirmation stayed on screen with
 * its buttons, `pendingRoutedAsk` null, the click delivering nothing.
 *
 * WHAT STOPS THAT is the caller owning the id it passes - `created` on the
 * outcome above, kept by the request across its own legs - and, one floor up,
 * the send gate's per-card hold, which means two requests are not on the card at
 * the same time in the first place. This function is the last step of that, not
 * the guard.
 *
 * It does NOT write anything in the thread. A question dropped in silence leaves
 * a quick-reply block nobody can answer: a caller whose question died without an
 * answer wants `closeRoutedAsk`.
 */
export function clearRoutedAsk(askId: string): void {
  if (!askId) return;
  for (const [taskId, r] of routed) {
    if (r.askId === askId) routed.delete(taskId);
  }
}

/**
 * What the card says to somebody who pressed a block that was already over.
 *
 * Here and not next to `pressedADeadQuickReply` in `shared/board.ts`: that one
 * is a rule about the shape of a thread and belongs on both sides of the wire,
 * while this is a sentence the SERVER writes into a card, like the two below it.
 */
export const DEAD_QUESTION_LINE =
  "Il blocco qui sopra non aspettava piu' una risposta: questo clic non e' stato consegnato a nessuno e non e' partito niente.";

/** The line that ends a question whose owner is gone, where the person reads. */
export const ENDED_LINE =
  "La domanda qui sopra non aspetta piu' una risposta: chi l'aveva posta non c'e' piu'.";

/**
 * MY question is over and NOBODY ANSWERED IT IN THE THREAD: close it where the
 * person is looking, then drop it.
 *
 * Clearing the registry is not enough, and that gap is a measured defect. The
 * comment keeps its quick replies, `pendingQuestionComment` keeps returning it -
 * the refusal trace next to it is `quiet` on purpose, so it does not take the
 * buttons away - and the drawer keeps sending its `answerTo`. The click then
 * reached a rendez-vous that no longer existed: nothing delivered, nothing said,
 * and a person who had every reason to believe they had confirmed. A plain agent
 * line under the question is what ENDS it for that reader (not quiet, not a
 * delivery), so the buttons go with it.
 *
 * Writes only while the entry is still here: a question answered in the thread
 * was already closed by the person's own comment, and a second line under it
 * would be the card telling them their answer went nowhere.
 */
export function closeRoutedAsk(deps: AskRoutingDeps, askId: string | undefined, line: string): boolean {
  if (!askId) return false;
  for (const [taskId, r] of routed) {
    if (r.askId !== askId) continue;
    // Left open on purpose (`releaseRoutedAsks`): its cancelled leg ends nothing.
    if (r.askerGone) return false;
    routed.delete(taskId);
    try {
      deps.comment({ taskId, projectId: r.projectId, content: line, options: [], sessionKey: r.sessionKey });
    } catch { /* the line explains; the entry is gone either way */ }
    return true;
  }
  return false;
}

/** @internal Solo per i test: il registro è memoria di processo. */
export function _resetRoutedAsks(): void {
  routed.clear();
}
