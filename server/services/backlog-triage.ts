/**
 * Backlog triage: twice a day, on every board that switched it on, a cheap
 * model sorts each backlog card into one of four outcomes.
 *
 *  - `todo`: an agent can do it with no decision from a person, no open card
 *    blocks it, and it still applies. Moving it costs nothing by itself: the
 *    dispatcher's own brakes (spend cap, memory brake) decide when it runs.
 *  - `ask`: it needs a person (spend, anything public, anything irreversible,
 *    real people's data, visual taste the card leaves open). A card where its
 *    author already wrote the visual direction is todo: the agent makes the
 *    remaining choices and the person approves them in review, on the before
 *    and after. Asking them their "preferences" again parked such a card for
 *    days, out of their sight. The card does NOT move: it stays in the
 *    backlog with a one-line "needs a person" comment (the person's decisions
 *    already reach them through another channel, so a status move would only
 *    fight it), and the park rule never archives it.
 *  - `done`: it was already done. It closes ONLY with a proof (a commit that is
 *    on the main branch, or the id of a finished card) that the code found AND
 *    a second model confirmed. Without both, the card stays.
 *  - `stay`: blocked, or an idea that is not ready, with the reason in a line.
 *
 * The backlog is not a parking lot. A card that stays with no open blocker and
 * nothing in its thread for `PARK_LIMIT_DAYS` is archived (restorable): the
 * decision is the code's, on facts of the database, never the model's. Cards
 * that already said when or who are left alone: a `wake_at` (it comes back by
 * itself on that day) or a channel that owns it (`channel_topic_id`: the agent
 * of that channel moves it, the board does not).
 *
 * A card that was MOVED into the backlog by a person, or by an agent acting for
 * one, was deferred on purpose: it is not sorted, moved or archived. The fact is
 * read from the signed status line of the last move, never from the wording of a
 * comment. A card born in the backlog, or parked there by the board itself, is
 * sorted as usual. The deferral ends when somebody moves the card out, or when
 * the card it is `blocked_by` finishes after the move.
 *
 * Off by default (`board_settings.backlog_triage`). Nothing here names a person,
 * a machine or a path: the repo path of a board comes from its project row.
 */
import type { Database } from "bun:sqlite";
import type { TaskService } from "./tasks";
import { STANDING_NOTE_PREFIX } from "./reconciler-topics-effects";
import { ownerWordsOf } from "./owner-request";
import { tryGetProvider } from "../providers";
import { bootTimerDelay } from "../lib/boot-timer-delay";
import type { CompletionOptions } from "../providers/types";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { resolveLandingBase } from "./worktree-base-ref";
import { dayOf, zonedParts } from "../lib/device-time-zone";
import { PERSON_SIGNER } from "../lib/request-signer";
import { AGENT_AUTHOR_PREFIX } from "../../shared/comment-author";

const BATCH_SIZE = 10;
const MAX_CARDS_PER_BOARD = 80;
const MODEL_TIMEOUT_MS = 120_000;
const CHECK_EVERY_MS = 10 * 60_000;
/** The two slots of the day, as local hours. */
const TRIAGE_HOURS = [7, 19] as const;
/** A `stay` card with no blocker and a silent thread for this long is archived. */
const PARK_LIMIT_DAYS = 14;
const DAY_MS = 86_400_000;
/** The cheap tier for the sorting; the check of a proof asks the provider's own default, a different model. */
export const CHEAP_MODEL: Record<string, string> = { "claude-code": "claude-haiku-4-5" };

type TriageAction = "todo" | "ask" | "done" | "stay";
type Tier = "triage" | "verify";

export interface TriageVerdict {
  id: string;
  action: TriageAction;
  /** One line: why the card goes where it goes. */
  reason: string;
  /** `ask`: the question for the person, one line. */
  question?: string;
  /** `done`: `commit:<sha>` or `card:<id>`. */
  proof?: string;
}

interface TriageCard {
  id: string;
  text: string;
  description: string | null;
  createdAt: string;
  blockedBy: string | null;
  /** A step of another card: it keeps its parent when it moves. */
  parentTaskId: string | null;
  /** True when this triage already wrote its "needs a person" line: the card waits for a person, it is not parked. */
  waitsForPerson: number;
  /** The last sign of life: the card's birth or the newest thread line that is neither this triage's nor the reconciler's. */
  quietSince: string;
}

export interface TriageReport { todo: number; ask: number; done: number; stay: number; archived: number }

export interface TriageDeps {
  now?: () => number;
  /** One model call: `triage` is the cheap tier, `verify` the provider's own default. Throws when no model answers. */
  ask?: (prompt: string, tier: Tier) => Promise<string>;
  /** Is this commit reachable from the board's main branch, as the land measures it (origin after a fetch)? */
  commitOnMain?: (boardId: string, sha: string) => boolean | Promise<boolean>;
  /**
   * Is there a model different from the sorting one to check a proof? Without it no card closes.
   * Defaults to what the connected provider can do; true when `ask` is injected.
   */
  hasSecondModel?: () => boolean;
}

type Svc = Pick<TaskService, "update" | "addComment" | "archive">;

const BY = "backlog-triage";

/** True when the connected provider has a cheap tier, so the check of a proof (its default) is a different model. */
function providerHasSecondModel(getProvider: typeof tryGetProvider = tryGetProvider): boolean {
  const name = getProvider()?.name;
  return !!name && name in CHEAP_MODEL;
}

/** The JSON array a model answered, tolerant of a fence around it; anything else is no verdict. */
export function parseVerdicts(answer: string): TriageVerdict[] {
  const text = answer.replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  let raw: unknown;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out: TriageVerdict[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r.id !== "string" || !["todo", "ask", "done", "stay"].includes(String(r.action))) continue;
    out.push({
      id: r.id, action: r.action as TriageAction, reason: String(r.reason ?? "").slice(0, 240),
      question: typeof r.question === "string" ? r.question : undefined,
      proof: typeof r.proof === "string" ? r.proof.trim() : undefined,
    });
  }
  return out;
}

/** The board's language; empty means the installation's own, Italian. */
const DEFAULT_LANGUAGE = "Italian";

/** Every line the service writes into a card, per language. */
const PHRASES = {
  it: {
    needsPerson: "Serve una persona: ",
    alreadyDone: (proof: string, reason: string) => `Già fatto. Prova: ${proof}. ${reason}`,
    stays: (reason: string) => `Resta in backlog: ${reason || "non ancora pronta"}`,
    workable: "fattibile da un agente",
    doneStatus: "già fatto, prova verificata",
    blockedBy: (id: string) => `bloccata da una card aperta (${id})`,
    looksDone: "sembra fatta ma senza prova verificata",
    noQuestion: "serve una persona ma non è stata scritta nessuna domanda",
    archived: (days: number, reason: string) => `Archiviata: ${days} giorni in backlog senza blocco, senza data di ritorno e senza proprietario${reason ? ` (${reason})` : ""}. Ripristinala dall'archivio della board quando è pronta.`,
  },
  en: {
    needsPerson: "Needs a person: ",
    alreadyDone: (proof: string, reason: string) => `Already done. Proof: ${proof}. ${reason}`,
    stays: (reason: string) => `Stays in the backlog: ${reason || "not ready"}`,
    workable: "workable by an agent",
    doneStatus: "already done, proof verified",
    blockedBy: (id: string) => `blocked by an open card (${id})`,
    looksDone: "looks done but no verified proof",
    noQuestion: "needs a person but no question was written",
    archived: (days: number, reason: string) => `Archived: ${days} days in the backlog with no blocker, no wake date and no owner${reason ? ` (${reason})` : ""}. Restore it from the board archive when it is ready.`,
  },
};
type Phrases = typeof PHRASES.it;

/** The lines in the board's language. Italian when empty or auto (the installation's own); English for any other language, since only these two are written. */
function phrasesFor(language: string): Phrases {
  const l = language.trim().toLowerCase();
  if (!l || l === "auto" || l === "inherit" || l === "it" || l.startsWith("ital")) return PHRASES.it;
  return PHRASES.en;
}

/** Every prefix a "needs a person" line can carry, in any language: the waiting check must find them all. */
const NEEDS_PERSON_PREFIXES = [PHRASES.it.needsPerson, PHRASES.en.needsPerson];

function buildTriagePrompt(cards: TriageCard[], language: string): string {
  const lines = cards.map((c) => `- id ${c.id} | created ${c.createdAt.slice(0, 10)} | ${c.blockedBy ? `blocked by open card ${c.blockedBy} | ` : ""}${c.parentTaskId ? "subtask | " : ""}${c.text}${c.description ? ` :: ${c.description.slice(0, 500).replace(/\s+/g, " ")}` : ""}`);
  return [
    "You sort the backlog cards of a task board. For EACH card below answer with one JSON object; reply with ONE JSON array and nothing else.",
    'Fields: {"id": string, "action": "todo"|"ask"|"done"|"stay", "reason": one line, "question": string, "proof": string}.',
    `Write \`reason\` and \`question\` in ${language}.`,
    "- todo: an agent can do it with no decision from a person, no open card blocks it, and it still applies today.",
    "- ask: it needs a person: spend, anything public, anything irreversible, real people's data, visual taste the card leaves open. Give `question` (one line). A technical choice (which approach, which design, whether to publish a probe) is NOT ask: an agent decides it, so it is todo.",
    "- Feedback where the person already describes what to change and how it should look (even loosely, even dictated) is todo, never ask: the agent decides the details and the person approves them in review. Do not ask them their preferences again.",
    "- done: it was already done. `proof` is REQUIRED: `commit:<sha>` of a commit on the main branch or `card:<id>` of the finished card that did it. No proof you can name means stay, not done.",
    "- A card whose blocker is already done is NOT blocked: it does not wake up by itself, so it is todo like any other workable card. A subtask is sorted like any card, and keeps its parent.",
    "- stay: blocked by an open card, or an idea that is not ready. `reason` says which.",
    "",
    ...lines,
  ].join("\n");
}

/**
 * SQL condition over `tasks t`: the last status line that brought the card into
 * the backlog is signed by a person or an agent (`?` = the person's signature,
 * `?` = the agent prefix), and no blocker of the card has finished since.
 */
const DEFERRED_BY_HAND = `EXISTS (
  SELECT 1 FROM (
    SELECT m.author, m.created_at FROM task_comments m
     WHERE m.task_id = t.id AND m.kind = 'status' AND substr(m.content, instr(m.content, '→') + 1, 7) = 'backlog'
     ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
  ) last
  WHERE (last.author = ? OR last.author LIKE ?)
    AND NOT EXISTS (SELECT 1 FROM tasks d WHERE d.id = t.blocked_by_task_id AND d.status = 'done' AND d.completed_at > last.created_at)
)`;

/** The ask of the live server: the connected provider, the cheap model for sorting, its default for the check. */
function makeTriageAsk(getProvider: typeof tryGetProvider = tryGetProvider) {
  return async (prompt: string, tier: Tier): Promise<string> => {
    const provider = getProvider();
    if (!provider?.connected) throw new Error("no model connected");
    const options: CompletionOptions = { timeoutMs: MODEL_TIMEOUT_MS, isolated: true, purpose: "backlog-triage" };
    const cheap = CHEAP_MODEL[provider.name];
    if (tier === "triage" && cheap) options.model = cheap;
    const out = await provider.complete([{ role: "user", content: prompt }], options);
    return out.content ?? "";
  };
}

function defaultCommitOnMain(db: Database): NonNullable<TriageDeps["commitOnMain"]> {
  return async (boardId, sha) => {
    const row = db.query("SELECT path FROM projects WHERE id = ?").get(boardId) as { path: string | null } | null;
    if (!row?.path || !/^[0-9a-f]{7,40}$/i.test(sha)) return false;
    // The same base a land measures against: origin/main after a fetch, the local main only when there is no remote copy.
    const base = await resolveLandingBase(defaultRunGit, row.path, "main");
    return (await defaultRunGit(row.path, ["merge-base", "--is-ancestor", sha, base])).code === 0;
  };
}

/** The card a `card:<id>` proof names: finished, on the same board, and not the card being closed. */
function finishedCard(db: Database, boardId: string, ref: string, selfId: string): { id: string; text: string } | null {
  if (!/^[A-Za-z0-9-]{4,36}$/.test(ref)) return null;
  const rows = db.query("SELECT id, text FROM tasks WHERE project_id = ? AND status = 'done' AND id LIKE ? AND id != ? LIMIT 2").all(boardId, `${ref}%`, selfId) as { id: string; text: string }[];
  return rows.length === 1 ? rows[0]! : null;
}

/**
 * The proof of a `done` verdict. TWO checks, and both must pass: the code finds the proof (the commit is on
 * main, the card is finished), then a second model, asked without the first one's reasoning, says whether
 * that proof really covers the card. A card that fails either stays in the backlog.
 */
async function proofHolds(db: Database, boardId: string, card: TriageCard, v: TriageVerdict, deps: Required<Pick<TriageDeps, "ask" | "commitOnMain" | "hasSecondModel">>): Promise<boolean> {
  // The same model for sorting and checking is no second opinion: no proof holds.
  if (!deps.hasSecondModel()) return false;
  const m = /^(commit|card):(\S+)$/.exec(v.proof ?? "");
  if (!m) return false;
  let evidence: string;
  if (m[1] === "commit") {
    if (!(await deps.commitOnMain(boardId, m[2]!))) return false;
    evidence = `commit ${m[2]} is on the main branch`;
  } else {
    const done = finishedCard(db, boardId, m[2]!, card.id);
    if (!done) return false;
    evidence = `card "${done.text}" is finished`;
  }
  const answer = await deps.ask(
    `A backlog card says:\n${card.text}${card.description ? `\n${card.description.slice(0, 800)}` : ""}\n\nProof offered that it is already done: ${evidence}.\nDoes this proof really cover the whole card? Answer with YES or NO on the first line.`,
    "verify",
  );
  return /^\s*yes\b/i.test(answer);
}

function apply(svc: Svc, taskId: string, action: TriageAction, reason: string, v: TriageVerdict, p: Phrases): void {
  if (action === "todo") {
    // A subtask keeps its parent: the card keeps its structure.
    svc.update({ taskId, actor: "agent", by: BY, patch: { status: "todo" }, statusReason: reason || p.workable });
  } else if (action === "ask") {
    // No status move: the card stays where it is, with one line saying a person is needed.
    svc.addComment({ taskId, author: BY, kind: "service", once: true, content: `${p.needsPerson}${v.question}` });
  } else if (action === "done") {
    // A system closes a card only with its verified proof, and the proof is in the comment right before.
    svc.addComment({ taskId, author: BY, kind: "service", content: p.alreadyDone(v.proof!, reason) });
    svc.update({ taskId, actor: "agent", by: BY, patch: { status: "done" }, statusReason: p.doneStatus, systemAction: { reason: "backlog_triage", closeProof: v.proof! } });
  } else {
    svc.addComment({ taskId, author: BY, kind: "service", once: true, content: p.stays(reason) });
  }
}

/** Not ready, nothing blocks it, and nobody wrote in its thread for `PARK_LIMIT_DAYS`. */
function isParked(card: TriageCard, now: number): boolean {
  if (card.blockedBy || card.waitsForPerson) return false;
  const last = Date.parse(card.quietSince);
  return Number.isFinite(last) && now - last >= PARK_LIMIT_DAYS * DAY_MS;
}

/** Archive first: if it refuses (a live card depends on this one), nothing is written and the card stays. */
function archiveParked(svc: Svc, card: TriageCard, reason: string, p: Phrases): void {
  svc.archive({ taskId: card.id });
  svc.addComment({ taskId: card.id, author: BY, kind: "service", content: p.archived(PARK_LIMIT_DAYS, reason) });
}

/** Sorts one board's backlog. Returns what moved; a model that cannot be asked leaves the cards where they are. */
export async function triageBoard(db: Database, svc: Svc, boardId: string, deps: TriageDeps = {}): Promise<TriageReport> {
  const ask = deps.ask ?? makeTriageAsk();
  const commitOnMain = deps.commitOnMain ?? defaultCommitOnMain(db);
  const hasSecondModel = deps.hasSecondModel ?? (deps.ask ? () => true : () => providerHasSecondModel());
  const now = (deps.now ?? Date.now)();
  const language = (db.query("SELECT language FROM board_settings WHERE project_id = ?").get(boardId) as { language: string | null } | null)?.language?.trim() || DEFAULT_LANGUAGE;
  const p = phrasesFor(language);
  const report: TriageReport = { todo: 0, ask: 0, done: 0, stay: 0, archived: 0 };
  // A card with a wake date, an owning channel or a deferral by hand already said when or who: the triage does not touch it.
  const rows = db.query(
    `SELECT t.id, t.text, t.description, t.created_at AS createdAt,
            (SELECT b.id FROM tasks b WHERE b.id = t.blocked_by_task_id AND b.status != 'done' AND b.archived = 0) AS blockedBy, t.parent_task_id AS parentTaskId,
            EXISTS (SELECT 1 FROM task_comments w WHERE w.task_id = t.id AND w.author = ? AND (w.content LIKE ? OR w.content LIKE ?)) AS waitsForPerson,
            MAX(t.created_at, COALESCE((SELECT MAX(c.created_at) FROM task_comments c WHERE c.task_id = t.id AND c.author != ? AND c.content NOT LIKE ?), '')) AS quietSince
       FROM tasks t WHERE t.project_id = ? AND t.status = 'backlog' AND t.archived = 0
        AND t.wake_at IS NULL AND t.channel_topic_id IS NULL AND NOT ${DEFERRED_BY_HAND}
      ORDER BY t.created_at ASC LIMIT ?`,
  ).all(BY, `${NEEDS_PERSON_PREFIXES[0]}%`, `${NEEDS_PERSON_PREFIXES[1]}%`, BY, `${STANDING_NOTE_PREFIX}%`, boardId, PERSON_SIGNER, `${AGENT_AUTHOR_PREFIX}%`, MAX_CARDS_PER_BOARD) as TriageCard[];

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const byId = new Map(batch.map((c) => [c.id, c]));
    let verdicts: TriageVerdict[];
    try { verdicts = parseVerdicts(await ask(buildTriagePrompt(batch, language), "triage")); } catch { continue; }
    for (const v of verdicts) {
      const card = byId.get(v.id);
      if (!card) continue;
      try {
        let action = v.action;
        let reason = v.reason;
        // A blocker still open is a fact of the database, not something the model may overrule.
        if (action === "todo" && card.blockedBy) { action = "stay"; reason = p.blockedBy(card.blockedBy.slice(0, 8)); }
        if (action === "done" && !(await proofHolds(db, boardId, card, v, { ask, commitOnMain, hasSecondModel }))) {
          action = "stay"; reason = p.looksDone;
        }
        if (action === "ask" && !v.question) { action = "stay"; reason = reason || p.noQuestion; }
        // What the owner asked for is never dropped here: this service has no note that weighs their words (KANBAN-OWNER-ARCHIVE-01).
        if (action === "stay" && isParked(card, now) && !ownerWordsOf(db, card.id).length) {
          archiveParked(svc, card, reason, p);
          report.archived++;
          continue;
        }
        apply(svc, card.id, action, reason, v, p);
        report[action]++;
      } catch (e) {
        console.warn("[backlog-triage] card skipped:", card.id, e instanceof Error ? e.message : e);
      }
    }
  }
  return report;
}

/** The half-day slot `ms` falls in (`YYYY-MM-DD@HH`), or null before the first slot of the day. */
function slotKey(ms: number): string | null {
  const hour = [...TRIAGE_HOURS].reverse().find((h) => zonedParts(ms).hour >= h);
  if (hour === undefined) return null;
  return `${dayOf(ms)}@${String(hour).padStart(2, "0")}`;
}

/** One round: every board that switched it on and has not been sorted in the current slot. */
export async function runBacklogTriage(db: Database, svc: Svc, deps: TriageDeps = {}): Promise<Record<string, TriageReport>> {
  const now = (deps.now ?? Date.now)();
  const slot = slotKey(now);
  const out: Record<string, TriageReport> = {};
  if (!slot) return out;
  const boards = db.query("SELECT project_id AS id FROM board_settings WHERE backlog_triage = 1").all() as { id: string }[];
  for (const { id } of boards) {
    const claimed = db.query("INSERT OR IGNORE INTO backlog_triage_runs (board_id, slot, at) VALUES (?, ?, ?)").run(id, slot, new Date(now).toISOString()).changes > 0;
    if (!claimed) continue;
    const report = await triageBoard(db, svc, id, deps);
    db.query("UPDATE backlog_triage_runs SET summary = ? WHERE board_id = ? AND slot = ?").run(JSON.stringify(report), id, slot);
    out[id] = report;
  }
  return out;
}

/** Boot: look every 10 minutes whether a slot is due. A failure is logged and never reaches anything else. */
export function startBacklogTriage(db: Database, svc: Svc): void {
  const safeRun = () => void runBacklogTriage(db, svc).catch((e) => console.warn("[backlog-triage] round failed:", e instanceof Error ? e.message : e));
  setTimeout(() => {
    safeRun();
    setInterval(safeRun, CHECK_EVERY_MS).unref?.();
  }, bootTimerDelay(90_000)).unref?.();
}
