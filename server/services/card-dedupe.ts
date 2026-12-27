/**
 * One gate for "this request is already a card", shared by every create route.
 *
 * A request that repeats an OPEN card (same normalized title, or same
 * idempotency key) is not refused: it is absorbed. The existing card gets a
 * service comment carrying what the repeated request said, so nothing the
 * second author wrote is lost, and the caller gets that card back instead of a
 * second one. A merely SIMILAR title keeps the old answer (409 `duplicate`):
 * similarity is a judgement and the caller decides.
 */
import type { Task } from "./task-shapes";
import type { TaskService } from "./tasks-service-types";
import { AUTOMATION_CARD_REFUSAL, automationCardReason } from "../../shared/agent-card-contract";

export interface RepeatedRequest {
  projectId: string;
  text: string;
  description?: string | null;
  idempotencyKey?: string | null;
  /** Who repeated it, for the comment ("agent:session", "agent:coordinator"). */
  by: string;
  /** Only first-level cards collide; the steps of a checklist legitimately repeat. */
  rootsOnly?: boolean;
  /**
   * A FUTURE STEP IS A CARD WITH A REAL LINK (KANBAN-124). Absorbing a
   * repeated `create_task` used to drop this on the floor: the twin it
   * returned had no blocker, and the caller (MCP's `create_task`) still said
   * "created task" — the same 17-24/11 shape, a dependency that only ever
   * lived in a comment nobody re-reads (review feedback, 26/11, point 5).
   */
  blockedByTaskId?: string | null;
}

/** Longest slice of the repeated description copied into the comment. */
const REPEATED_DESCRIPTION_MAX_CHARS = 1500;

export type DedupeVerdict =
  | { kind: "absorbed"; task: Task }
  | { kind: "similar"; twins: Array<{ id: string; text: string; score: number }> }
  | { kind: "none" };

/** The service comment written on the card that absorbed a repeated request. */
export function repeatedRequestNote(req: Pick<RepeatedRequest, "text" | "description" | "by">): string {
  const description = (req.description ?? "").trim();
  const body = description.length > REPEATED_DESCRIPTION_MAX_CHARS
    ? `${description.slice(0, REPEATED_DESCRIPTION_MAX_CHARS)}…`
    : description;
  const lines = [`Richiesta ripetuta da ${req.by}: nessuna card nuova, il testo è qui.`, `Titolo: ${req.text.trim()}`];
  if (body) lines.push(`Descrizione: ${body}`);
  return lines.join("\n");
}

/**
 * Looks the request up on the board and, when an open card already says it,
 * writes the note on that card. `allowDuplicate` skips the whole gate, same as
 * before: an explicit override stays an explicit override.
 */
export function absorbRepeatedRequest(
  svc: Pick<TaskService, "findOpenTwin" | "findDuplicates" | "addComment" | "update">,
  req: RepeatedRequest,
  opts: { allowDuplicate?: boolean } = {},
): DedupeVerdict {
  if (opts.allowDuplicate) return { kind: "none" };
  const text = req.text.trim();
  if (!text && !req.idempotencyKey) return { kind: "none" };
  const twin = svc.findOpenTwin({
    projectId: req.projectId, text, idempotencyKey: req.idempotencyKey, rootsOnly: req.rootsOnly,
  });
  if (twin) {
    svc.addComment({
      // `once`: a caller retrying the very same call must not stack identical notes.
      taskId: twin.id, author: "system", kind: "service", projectId: req.projectId, once: true,
      content: repeatedRequestNote({ text, description: req.description, by: req.by }),
    });
    // The twin absorbed the request, but not the ONE thing that made this
    // request different from a plain repeat: who it is waiting on. Without
    // this the twin is dispatchable with no blocker at all, exactly the gap
    // this whole round of fixes is about (review feedback, 26/11, point 5).
    let patched = twin;
    if (req.blockedByTaskId && req.blockedByTaskId !== twin.blockedByTaskId) {
      patched = svc.update({
        taskId: twin.id, actor: "agent", by: req.by, projectId: req.projectId,
        patch: { blockedByTaskId: req.blockedByTaskId },
      });
    }
    return { kind: "absorbed", task: patched };
  }
  if (!text) return { kind: "none" };
  const near = svc
    .findDuplicates({ projectId: req.projectId, text, limit: 3, rootsOnly: req.rootsOnly })
    .filter((n) => n.duplicate);
  if (near.length === 0) return { kind: "none" };
  return {
    kind: "similar",
    twins: near.map((n) => ({ id: n.task.id, text: n.task.text, score: Number(n.score.toFixed(3)) })),
  };
}

/** What a caller declared about a card born from automation. */
export interface AutomationCardRequest extends Omit<RepeatedRequest, "by"> {
  createdBy: string;
  fingerprint?: string | null;
  blocks?: string | null;
  source?: string | null;
  kind?: string | null;
  /** Monitored causes (`cron:*` with a fingerprint) are exempt from the reason test: the cause IS the reason. */
  allowDuplicate?: boolean;
  /** Only an identical title or cause is a repeat: titles that differ in a machine name are not. */
  noNearTitle?: boolean;
  /**
   * A closed card stays closed when the repeated request says nothing the card
   * has not already heard. For callers that send requests; the server's own
   * probes leave it off, because the same text after a green check is a relapse,
   * and so does the door for a CI fault (a request carrying a cure fingerprint).
   */
  keepClosedWhenNothingNew?: boolean;
  /** Refuse (409) instead of warning. Defaults to `automationGateEnforced()`. */
  enforce?: boolean;
}

export type AutomationVerdict =
  | { kind: "proceed"; warning?: string; fingerprint?: string }
  | { kind: "merged"; task: Task }
  | { kind: "refused"; error: string; code: string; status: number };

/**
 * The reason test REFUSES by default (409 with what to send). The callers
 * send `kind`, `blocks` or `source`, and the dry replay on the real board
 * (`scripts/replay-automation-gate.ts`) refused no card a person asked for.
 * `TOPICS_AUTOMATION_GATE=warn` goes back to "born with a note".
 */
/** `TOPICS_AUTOMATION_GATE=off` skips the whole gate (test servers seed repeated titles). */
export function automationGateOff(): boolean {
  return (process.env.TOPICS_AUTOMATION_GATE ?? "").trim().toLowerCase() === "off";
}

/**
 * Days a closed card stays the home of its recurring signal (`TOPICS_RECURRENCE_WINDOW_DAYS`).
 * Default 7; 0 = a closed card is history and the signal opens a new one.
 */
export function recurrenceWindowDays(): number {
  const raw = Number((process.env.TOPICS_RECURRENCE_WINDOW_DAYS ?? "").trim());
  return (process.env.TOPICS_RECURRENCE_WINDOW_DAYS ?? "").trim() !== "" && Number.isFinite(raw) && raw >= 0 ? raw : 7;
}

export function automationGateEnforced(): boolean {
  const mode = (process.env.TOPICS_AUTOMATION_GATE ?? "").trim().toLowerCase();
  return mode !== "warn" && mode !== "off";
}

/** The note written on a card born without a reason while the gate only warns. */
export const AUTOMATION_WARNING_PREFIX = "Born without a declared reason.";

/**
 * Several agents report the same red CI of main under unrelated titles and
 * none declares a key. A title that names main, a CI stage and a failure gets
 * one derived cause key, so the second report folds into a comment. A wrong
 * fold loses nothing: the text of the folded request is kept in the comment.
 */
export function mainCiCauseKey(text: string, projectId: string): string | null {
  const t = text.toLowerCase();
  if (!/\bmain\b/.test(t)) return null;
  if (!/\b(ci|gates?|bundle|check|checks|build|test|tests|e2e)\b/.test(t)) return null;
  if (!/(fall|rott|ross|\bred\b|fail|broken)/.test(t)) return null;
  // Same key the main-ci cron declares, so a report folds into the cron card too.
  return `main-ci:${projectId}`;
}

/**
 * A card opened because it blocks another one: the note tells that card's thread,
 * and the dependency is wired unless the card already has a blocker. A note alone
 * stops nothing: the blocked card keeps being redispatched and redoes the same
 * analysis. Returns the updated blocked card when the link was set.
 */
export function noteAndWireBlocker(
  svc: TaskService,
  req: { blockedId: string; blockerId: string; projectId: string; by: string },
): Task | null {
  svc.addComment({
    taskId: req.blockedId, author: "system", kind: "service", quiet: true, projectId: req.projectId,
    content: `Card ${req.blockerId} was opened because it blocks this one.`,
  });
  const blocked = svc.get(req.blockedId, { projectId: req.projectId })?.task;
  if (!blocked || blocked.blockedByTaskId || blocked.id === req.blockerId) return null;
  return svc.update({
    taskId: blocked.id, actor: "agent", by: req.by, projectId: req.projectId,
    patch: { blockedByTaskId: req.blockerId },
  });
}

/** Anything that is not the interface is automation. */
export function isAutomationCreator(createdBy: string | null | undefined): boolean {
  return !!createdBy && createdBy !== "human";
}

/**
 * THE GATE OF AUTOMATIC BIRTH. Interface cards pass untouched. For automation:
 * a repeat (same declared cause, same normalized title) of an open card becomes
 * a quiet comment on it; otherwise the card must declare why it exists.
 */
export function gateAutomationCard(
  svc: Pick<TaskService, "findOpenTwin" | "findDuplicates" | "addComment" | "get"> & Partial<Pick<TaskService, "findClosedTwin" | "update">>,
  req: AutomationCardRequest,
  now: number = Date.now(),
): AutomationVerdict {
  if (!isAutomationCreator(req.createdBy) || automationGateOff()) return { kind: "proceed" };
  const text = req.text.trim();
  const declaredFingerprint = (req.fingerprint ?? "").trim();
  const fingerprint = declaredFingerprint || (isAutomationCreator(req.createdBy) ? (mainCiCauseKey(text, req.projectId) ?? "") : "");
  if (!req.allowDuplicate && (text || fingerprint)) {
    let twin = svc.findOpenTwin({
      projectId: req.projectId, text, fingerprint, idempotencyKey: req.idempotencyKey, rootsOnly: req.rootsOnly,
    });
    // Automation re-words the same cause ("main CI red" / "CI of main failing"):
    // for it a near-identical title on a card still open is a repeat too. The
    // text is kept as a comment, so a wrong merge loses nothing.
    // Short titles and titles that differ in a number ("Card 1" / "Card 2") are
    // distinct work, never a re-wording: only long, same-numbered titles qualify.
    if (!twin && !req.noNearTitle && text && text.split(/\s+/).length >= 5) {
      const digitsOf = (value: string): string => (value.match(/\d+/g) ?? []).join(",");
      for (const near of svc.findDuplicates({ projectId: req.projectId, text, limit: 3, rootsOnly: req.rootsOnly })) {
        if (!near.duplicate || digitsOf(near.task.text) !== digitsOf(text)) continue;
        let card: Task | null = null;
        try { card = svc.get(near.task.id, { projectId: req.projectId })?.task ?? null; } catch { card = null; }
        if (card !== null && card.status !== "done") { twin = card as Task; break; }
      }
    }
    if (twin) {
      svc.addComment({
        taskId: twin.id, author: "system", kind: "service", quiet: true, projectId: req.projectId,
        content: repeatedRequestNote({ text, description: req.description, by: req.createdBy }),
      });
      return { kind: "merged", task: twin };
    }
  }
  // A closed card with the same cause is the home of a recurring signal: it comes back, it is not a new card.
  const windowDays = recurrenceWindowDays();
  if (fingerprint && windowDays > 0 && svc.findClosedTwin && svc.update) {
    const closed = svc.findClosedTwin({ projectId: req.projectId, fingerprint, sinceMs: now - windowDays * 86_400_000, rootsOnly: req.rootsOnly });
    if (closed) {
      if (req.keepClosedWhenNothingNew && declaredFingerprint && !bringsNewFacts(svc, closed, req)) {
        svc.addComment({
          taskId: closed.id, author: "system", kind: "service", quiet: true, once: true, projectId: req.projectId,
          content: `Same request from ${req.createdBy} with no new facts: the card stays closed.`,
        });
        return { kind: "merged", task: closed };
      }
      return { kind: "merged", task: reopenRecurring(svc as ReopenSvc, closed, req, text) };
    }
  }
  const monitored = req.createdBy.startsWith("cron:") && !!declaredFingerprint;
  const enforce = req.enforce ?? automationGateEnforced();
  let warning: string | undefined;
  if (!monitored && !automationCardReason({ blocks: req.blocks, source: req.source, kind: req.kind })) {
    if (enforce) return { kind: "refused", error: AUTOMATION_CARD_REFUSAL, code: "no_reason", status: 409 };
    warning = `${AUTOMATION_WARNING_PREFIX} ${AUTOMATION_CARD_REFUSAL} It was accepted for now; the creation will be refused once the callers send these fields.`;
  }
  const blocks = (req.blocks ?? "").trim();
  if (blocks) {
    let target: ReturnType<TaskService["get"]> | null = null;
    try { target = svc.get(blocks, { projectId: req.projectId }); } catch { target = null; }
    if (!target) {
      const error = `\`blocks\` names card ${blocks}, which is not on this board.`;
      if (enforce) return { kind: "refused", error, code: "unknown_blocks", status: 409 };
      warning = `${warning ? `${warning} ` : ""}${error}`;
    }
  }
  const derived = !declaredFingerprint && fingerprint ? { fingerprint } : {};
  return warning ? { kind: "proceed", warning, ...derived } : { kind: "proceed", ...derived };
}

/**
 * False when the closed card already holds this very request: as its own
 * description or as an earlier recurrence. A request without a description
 * always counts as new: some callers PATCH the facts in right after the POST,
 * so the title alone cannot say nothing changed.
 */
function bringsNewFacts(svc: Pick<TaskService, "get">, closed: Task, req: AutomationCardRequest): boolean {
  const norm = (value: string): string => value.slice(0, REPEATED_DESCRIPTION_MAX_CHARS).replace(/\s+/g, " ").trim().toLowerCase();
  const description = (req.description ?? "").trim();
  if (!description) return true;
  const said = norm(description);
  const heard = (svc.get(closed.id, { projectId: req.projectId })?.comments ?? [])
    .filter((c) => c.content.startsWith(RECURRENCE_NOTE_PREFIX))
    .map((c) => c.content.slice(c.content.indexOf(": ") + 2));
  return ![closed.description ?? "", ...heard].some((known) => norm(known) === said);
}

type ReopenSvc = Pick<TaskService, "get" | "addComment" | "update">;

/** Puts a done card back in todo and says the signal came back. */
export function reopenRecurring(svc: ReopenSvc, closed: Task, req: Pick<AutomationCardRequest, "projectId" | "createdBy" | "description">, text: string): Task {
  const previous = svc.get(closed.id, { projectId: req.projectId })?.comments ?? [];
  const times = previous.filter((c) => c.content.startsWith(RECURRENCE_NOTE_PREFIX)).length + 2;
  const reopened = svc.update({ taskId: closed.id, actor: "agent", by: req.createdBy, projectId: req.projectId, patch: { status: "todo" } });
  const reason = (req.description ?? "").trim() || text;
  svc.addComment({
    taskId: closed.id, author: "system", kind: "service", projectId: req.projectId,
    content: `${RECURRENCE_NOTE_PREFIX} (${times}° volta): ${reason.slice(0, REPEATED_DESCRIPTION_MAX_CHARS)}`,
  });
  return reopened;
}

const RECURRENCE_NOTE_PREFIX = "Ricomparso";
