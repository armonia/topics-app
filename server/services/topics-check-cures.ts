/**
 * The cures of the self-check round (CHECK-03): a recognised cause is healed by
 * the cure the dispatcher already has, reversibly, with one line on the card it
 * touched. A cause with no cure, or a cure that did not clear the red by the
 * next round, opens one investigation card per problem key on the board chosen
 * in the settings, under a daily cap. With no board chosen nothing is opened.
 *
 * Nothing here names a machine, a host or an account: the board and the cap live
 * in the `topicsCheck` setting, and the default (no board) is off and works.
 */
import type { Database } from "bun:sqlite";
import { hangBreaker, WAKE_FAIL_THRESHOLD } from "./wake-breaker";
import { EMPTY_RUN_PIN_MS } from "./task-dispatcher-remote-node-empty";
import { isAgentWorking, PARKED_STOPPED, statusEventEnters } from "../../shared/board";
import { cardWaitsOnPerson } from "../../shared/review-place-field";
import { AGENT_ASSIGNEE, BOUNCE_CURE_NOTE, bounceCuredAt, CAUSE_TEXT, hasRecordedTodoWait, moveTarget, pingPongCards, type CureOutcome, type CureReport, type InvestigationSettings, type Move, type Sample, type StuckCause, type Thresholds } from "./topics-check";
import type { Task, TaskService } from "./tasks";
import { availableMemGB, DISPATCH_MEM_FLOOR_GB, DISPATCH_MEM_FLOOR_NATIVE_GB } from "./dispatch-capacity";
import type { HeldMemory } from "./mem-signal";
import { fullestWorktreeVolume } from "../../scripts/lib/git/worktree-disk";
import { worktreeRootDir } from "./worktree-root";
import { resolveAgentRuntime, resolveWorktreeDiskFloorGb } from "./app-settings";
import { gateAutomationCard } from "./card-dedupe";
import { reservationForRuntime } from "./dispatch-no-check-exemption";
import { createSilentNodeCure } from "./topics-check-silent-nodes";

export type ProblemCause = StuckCause | "bounce";
export interface Problem {
  key: string; cause: ProblemCause; taskId: string;
  /** The key of the investigation card when several problems share one: the steps of the same idle parent. */
  cardKey?: string;
}
export type { CureOutcome, CureReport };

/** Key prefix of the investigation cards: the daily cap counts the cards that carry it. */
const INVESTIGATION_KEY = "topics-check:";

/** The author on a requeue/park note, so `unknownRetries` can count only its own tries. */
const UNKNOWN_CURE_AUTHOR = "topics-check";
/** Fresh shots an "unknown" card gets before it is parked for a human to look at it. */
export const UNKNOWN_RETRY_CAP = 2;

export interface CureDeps {
  db: Database;
  svc: Pick<TaskService, "get" | "update" | "addComment" | "create" | "release" | "findOpenTwin" | "findDuplicates">;
  /** The dispatcher's own reassignment of a card pinned to a machine that cannot run it; true = the card moved. */
  reassign: (task: Task) => boolean;
  /** Publishes a changed card to the open views. */
  emit: (task: Task) => void;
  breaker?: Pick<typeof hangBreaker, "failure" | "isOpen">;
  now?: () => number;
  /** Is a disk or RAM floor active at the time of the cure? Absent = assume active. */
  resourceFloorActive?: () => boolean;
  /** Why a card waiting for memory needs no investigation right now, or `null`. Absent = investigate. */
  memorySilence?: () => string | null;
}

/** Author of the investigation cards for the automation gate (`cron:` + a fingerprint = monitored cause). */
const INVESTIGATION_CREATOR = "cron:topics-check";
/** Causes that are a wait on purpose or a scarce resource: investigated once, never reopened. */
const RECURRING_WAITS: ReadonlySet<StuckCause> = new Set(["resources", "chain-parked", "parent-idle"]);

/** What a bounce is, for the title of its investigation card (no stuck cause describes it). */
const BOUNCE_TEXT = "la card rimbalza fra i nodi"; // allow-italian: board card title

/**
 * One key per problem: two different problems never share a card. A bounce counts only the moves inside the
 * window and made after the card was last cured (`curedAt`): the same old moves never convict a cure twice.
 */
export function problemsOf(sample: Sample, t: Thresholds, curedAt: ReadonlyMap<string, number> = new Map()): Problem[] {
  const stuck = sample.stuck.filter((c) => c.cause !== "person").map((c): Problem => ({ key: `${c.cause}:${c.id}`, cause: c.cause, taskId: c.id }));
  const recent = sample.moves.filter((m: Move) => m.at >= sample.at - t.cardMovesWindowMin * 60_000 && m.at > (curedAt.get(m.id) ?? 0));
  const bounces = [...pingPongCards(recent, t)].map((id): Problem => ({ key: `bounce:${id}`, cause: "bounce", taskId: id }));
  return [...stuck, ...bounces];
}

/**
 * The deps the server boot hands to the cures: the dispatcher's own reassignment with the settings of the
 * card's own board (its pinned model counts), and its own publisher for the views.
 */
export function cureDepsOf(
  db: Database,
  svc: CureDeps["svc"] & { getBoardSettings(projectId: string): { dispatchModel?: string | null } },
  dispatcher: { reassignFromForbidden(task: Task, settings: { dispatchModel?: string | null }): boolean; emitTask(task: Task): void; busyCount(): number },
  reads: {
    /** The dispatcher's memory window (`memSignal.held()`): the figure its memory brake reads. */
    heldMemory: () => HeldMemory;
    /** Free GB of the fullest worktree volume (`nodeWorktreeFreeGb`): the figure the dispatcher's floor reads. */
    diskGB?: () => number | null;
    /** Free memory now, in GB; tests pass it so the host's own RAM never decides the floor. */
    memGB?: () => number | null;
  },
): CureDeps {
  const { heldMemory, diskGB, memGB } = reads;
  return {
    db, svc,
    reassign: (task) => dispatcher.reassignFromForbidden(task, svc.getBoardSettings(task.projectId)),
    emit: (task) => dispatcher.emitTask(task),
    resourceFloorActive: () => resourceFloorActiveNow({ diskGB, memGB }),
    memorySilence: () => memorySilenceReason({ held: heldMemory(), agentsWorking: dispatcher.busyCount() }),
  };
}

/**
 * Is a machine floor holding cards right now? The memory floor is the one the
 * dispatcher applies for the runtime in force: 12 GB when agents are CLI
 * processes, 6 GB native. A fixed 12 read "floor active" on a native machine with
 * 8 GB free, where the dispatcher was admitting.
 */
export function resourceFloorActiveNow(read: {
  diskGB?: () => number | null; memGB?: () => number | null; diskFloorGB?: () => number; runtime?: () => string;
} = {}): boolean {
  const disk = (read.diskGB ?? (() => fullestWorktreeVolume([worktreeRootDir()])?.freeGb ?? null))();
  const mem = (read.memGB ?? (() => availableMemGB()))();
  const memFloor = (read.runtime ?? resolveAgentRuntime)() === "cli" ? DISPATCH_MEM_FLOOR_GB : DISPATCH_MEM_FLOOR_NATIVE_GB;
  return (disk != null && disk < (read.diskFloorGB ?? resolveWorktreeDiskFloorGb)()) || (mem != null && mem < memFloor);
}

/**
 * A card waiting for memory waits legitimately while the lowest reading of the last 2 minutes is under the
 * runtime's floor, plus the next agent, plus a normal reservation per agent already working (about 1 GB
 * native). Deliberately NOT the brake's own line: an oversized reserve there is the defect to find. A window
 * not yet full (the first 2 minutes after a boot) is left to the next round; memory that cannot be measured
 * is investigated. Returns the service line that says why no investigation opens, or `null` to open it.
 */
export function memorySilenceReason(read: { held: HeldMemory; agentsWorking: number; runtime?: () => string }): string | null {
  const { held, agentsWorking } = read;
  if (!held.measurable) return null;
  if (held.heldGB == null) return "Memoria: nessuna indagine per ora, la finestra di 2 minuti non è ancora piena. Ricontrollo al giro dopo."; // allow-italian: service line in the Verifica row
  const isCli = (read.runtime ?? resolveAgentRuntime)() === "cli";
  const line = (isCli ? DISPATCH_MEM_FLOOR_GB : DISPATCH_MEM_FLOOR_NATIVE_GB) + reservationForRuntime(isCli) * (1 + agentsWorking);
  if (held.heldGB >= line) return null;
  return `Memoria: nessuna indagine, il minimo degli ultimi 2 minuti è ${held.heldGB.toFixed(1)} GB, sotto i ${line.toFixed(1)} GB ` // allow-italian: service line in the Verifica row
    + `(pavimento, una card in più e ${agentsWorking} agenti al lavoro). L'attesa è normale.`; // allow-italian: service line in the Verifica row
}

interface CardState {
  task: Task; runOpen: boolean;
  /** Delegated or mirror cards are bound to their node: no cure moves them. */
  bound: boolean;
  /** Pinned to a machine by a person, not by the system. */
  personPin: boolean;
  /** `stay_local` set by a person (no pin expiry running): "none of our machines", so no cure reassigns it. */
  stayLocal: boolean;
  /** True when a card the sample called "unknown" has since moved on in a way the sample could not see: a live
   * agent turn, a human question, the review stage, or a person holding it. None of these is `cure`'s to touch. */
  waitingOnSomeoneElse: boolean;
  /** Delivered and waiting for CI: not stuck until the ceiling written on the card has passed. */
  awaitsCi: boolean;
}

export function createCures(deps: CureDeps) {
  const { db, svc } = deps;
  const now = deps.now ?? Date.now;
  const breaker = deps.breaker ?? hangBreaker;
  const silentNodes = createSilentNodeCure({ db, svc, emit: deps.emit, now: deps.now });
  /** Cured last round: still red this round means the cure did not work. */
  const cured = new Set<string>();

  /**
   * When each bounced card was last cured, read from the database (it survives a restart): only the moves after
   * that count against the cure.
   */
  function curedAtOf(sample: Sample): Map<string, number> {
    const at = new Map<string, number>();
    for (const id of new Set(sample.moves.map((m) => m.id))) {
      const cured = bounceCuredAt(db, id);
      if (cured > 0) at.set(id, cured);
    }
    return at;
  }

  /**
   * Did the system's own last move put the card on the machine it sits on now? The dispatcher's reassignment
   * (`reassignFromForbidden`) moves a card with a plain `machineId` patch, which clears `overflowed_at`: the card
   * then reads as pinned by a person, and a card ping-ponging between two nodes that way was never pinned here
   * (card 4d798b0b). The last move note naming the current machine says the pin is the system's.
   * Read from the database, never from the sample: a card that bounces on every dispatcher tick has already moved
   * again by the time the cure runs, so the sample's last move names the other node and the pin looked a person's.
   */
  function systemPlaced(task: Task): boolean {
    if (!task.machineId) return false;
    const last = db.query("SELECT content FROM task_comments WHERE task_id = ? AND content LIKE 'Spostata %' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(task.id) as { content: string } | null;
    const to = last ? moveTarget(last.content) : "";
    if (!to) return false;
    const machine = db.query("SELECT name FROM machines WHERE id = ?").get(task.machineId) as { name: string | null } | null;
    return machine?.name === to;
  }

  const note = (taskId: string, content: string) => svc.addComment({ taskId, author: "system", kind: "service", content });

  /** When a person (never this cure, never the dispatcher) last put the card back into `todo`: the moment the
   * count below restarts from, so a card a person looked at and requeued does not land straight back in the park
   * it was just pulled out of. */
  function personReopenedAt(taskId: string): string | null {
    const rows = db.query("SELECT author, content, created_at FROM task_comments WHERE task_id = ? AND kind = 'status' ORDER BY created_at DESC")
      .all(taskId) as { author: string; content: string; created_at: string }[];
    return rows.find((r) => statusEventEnters(r.content, "todo") && r.author !== "system" && r.author !== "dispatcher" && r.author !== UNKNOWN_CURE_AUTHOR)?.created_at ?? null;
  }

  /** How many times `topics-check` already requeued this card for "unknown" since it was last parked, or since a
   * person last put it back in `todo`: the readable cap before it parks it instead. */
  const unknownRetries = (taskId: string): number =>
    (db.query("SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND author = ? AND content LIKE 'Rimessa in coda%' AND created_at > ?")
      .get(taskId, UNKNOWN_CURE_AUTHOR, personReopenedAt(taskId) ?? "") as { n: number }).n;

  /** The card as the database has it now; null when it is gone or archived. */
  function read(taskId: string): CardState | null {
    const task = svc.get(taskId)?.task;
    if (!task) return null;
    const row = db.query(
      "SELECT node_run_open AS open, archived, delegated_start_capability_id AS delegated, claude_task_id AS cid, overflowed_at AS overflowed, stay_local_until AS stayLocalUntil, review_wait_until AS reviewWait FROM tasks WHERE id = ?",
    ).get(taskId) as { open: number | null; archived: number | null; delegated: string | null; cid: string | null; overflowed: string | null; stayLocalUntil: string | null; reviewWait: string | null } | null;
    if (!row || row.archived) return null;
    const personAssignee = task.status === "in_progress" && !!task.assignedTo && !AGENT_ASSIGNEE.test(task.assignedTo);
    return {
      task, runOpen: row.open === 1,
      bound: !!row.delegated || !!row.cid?.startsWith("node-run:"),
      personPin: !!task.machineId && !row.overflowed,
      stayLocal: task.stayLocal && !(row.stayLocalUntil && Date.parse(row.stayLocalUntil) <= now()),
      waitingOnSomeoneElse: isAgentWorking(task.dispatchState) || cardWaitsOnPerson(task) || task.stage === "human_review" || personAssignee,
      awaitsCi: task.status === "in_progress" && Date.parse(row.reviewWait ?? "") > now(),
    };
  }

  /** The cure of one cause, or false when there is none (or it had nothing to do). */
  function cure(p: Problem, { task, runOpen, bound, personPin, stayLocal, waitingOnSomeoneElse }: CardState): boolean {
    switch (p.cause) {
      case "offline":
      case "seats": {
        // The dispatcher's reassignment is made for queued cards.
        if (task.status === "todo" && !runOpen && !bound && !!task.machineId) return deps.reassign(task);
        // A working card whose run is open on a machine that is off: that run will never report back. Close it and
        // requeue the card, then let the dispatcher move it to a machine that answers. A machine a person chose,
        // a delegated card, or one a person holds is not ours.
        if (p.cause !== "offline" || task.status !== "in_progress" || !runOpen || bound || personPin || !task.machineId || cardWaitsOnPerson(task) || task.stage === "human_review") return false;
        db.query("UPDATE tasks SET node_run_open = 0 WHERE id = ?").run(task.id);
        const requeued = svc.release({
          taskId: task.id, requeue: true, by: UNKNOWN_CURE_AUTHOR,
          reason: "La macchina è spenta e la corsa non risponde più: chiudo la corsa e rimetto la card in coda.", // allow-italian: board comment
        });
        deps.emit(requeued);
        deps.reassign(svc.get(task.id)?.task ?? requeued);
        return true;
      }
      case "hung-node": {
        if (!task.machineId) return false;
        for (let i = 0; i < WAKE_FAIL_THRESHOLD; i++) breaker.failure(task.machineId);
        note(task.id, "Il nodo non risponde più: non gli mando altre card finché la finestra non si chiude da sola."); // allow-italian: board comment
        return true;
      }
      case "missed-run": {
        // The scheduled run never fired: the dispatcher skips a scheduled card on purpose, so the card waits
        // forever. Dropping the schedule hands it back to the queue. A run, a node or a person holding it is not ours.
        if (task.status !== "todo" || runOpen || bound || waitingOnSomeoneElse || !task.scheduled) return false;
        const freed = svc.update({ taskId: task.id, actor: "agent", by: "topics-check", patch: { scheduled: null } });
        deps.emit(freed);
        note(task.id, "La corsa programmata è passata senza partire: tolgo il programma e la rimetto in coda."); // allow-italian: board comment
        return true;
      }
      case "bounce": {
        // A pin a person chose is theirs: a card the system put on a node is the one a bounce can move.
        if (task.status !== "todo" || runOpen || bound || personPin || task.stayLocal) return false;
        const pinned = svc.update({ taskId: task.id, actor: "agent", by: "topics-check", patch: { machineId: null, stayLocal: true, stayLocalUntil: new Date(now() + EMPTY_RUN_PIN_MS).toISOString() } });
        deps.emit(pinned);
        note(task.id, BOUNCE_CURE_NOTE);
        return true;
      }
      case "parent-idle": {
        // A step is its parent's checklist: nobody works it once the parent left the work (review or done). A
        // parent that is merely queued or parked may still start, so its steps stay where they are.
        // An `in_progress` step counts too when nobody holds it (no live turn, no person, no review stage).
        if ((task.status !== "todo" && task.status !== "in_progress") || !task.parentTaskId || runOpen || bound || task.blockedByTaskId || waitingOnSomeoneElse) return false;
        const parent = svc.get(task.parentTaskId)?.task;
        // A parent in backlog never starts by itself (a person moves it) and a missing one never will: both free the step too.
        // A todo parent whose dispatch failed has spent its attempts: the dispatcher parked it for a person, so its steps never start either.
        const parentGaveUp = !!parent && parent.status === "todo" && parent.dispatchState === "failed";
        if (parent && parent.status !== "review" && parent.status !== "done" && parent.status !== "backlog" && !parentGaveUp) return false;
        const freed = svc.update({ taskId: task.id, actor: "agent", by: "topics-check", patch: { parentTaskId: null } });
        deps.emit(freed);
        note(task.id, "Il genitore non è più al lavoro: questo passo diventa una card a sé, così la coda lo prende."); // allow-italian: board comment
        return true;
      }
      // "chain-parked" has no cure of its own here: `deriveQueueReason` (shared/board.ts) only reports a card's
      // blocker as open when its DIRECT blocker is neither done nor archived, and `isDispatchBlocked` re-reads
      // the same fact live on every dispatch tick. A card whose direct blocker just finished is no longer
      // "blocked" for either of them by the next tick, with nothing here needed to make that happen; a card
      // still classified "chain-parked" has a direct blocker that is genuinely still open, which this cure
      // cannot clear without un-blocking a card that is not actually free yet. It falls through to `investigate`.
      case "unknown": {
        // The sample can be up to half a minute old: re-check everything it could not see happen in the
        // meantime. Only an `in_progress` card with no live turn, no open question, no review stage and no
        // person holding it is actually "unknown" — a `todo` card was never the cause this cures, and a
        // card the system cannot touch (a run, its node, a person's pin) is never this cure's to move.
        if (task.status !== "in_progress" || runOpen || bound || personPin || stayLocal || waitingOnSomeoneElse) return false;
        const tries = unknownRetries(task.id);
        if (tries < UNKNOWN_RETRY_CAP) {
          const requeued = svc.release({
            taskId: task.id, requeue: true, by: UNKNOWN_CURE_AUTHOR,
            reason: `Rimessa in coda (giro ${tries + 1} di ${UNKNOWN_RETRY_CAP}): nessun turno vivo e nessuna domanda aperta, forse una ripartenza basta.`, // allow-italian: board comment
          });
          deps.emit(requeued);
          return true;
        }
        const parked = svc.release({
          taskId: task.id, requeue: false, by: UNKNOWN_CURE_AUTHOR, parkState: PARKED_STOPPED,
          reason: `Tolta dalla coda dopo ${UNKNOWN_RETRY_CAP} tentativi a vuoto: nessun turno vivo e nessuna domanda aperta, serve un occhio umano.`, // allow-italian: board comment
        });
        deps.emit(parked);
        return true;
      }
      default:
        return false;
    }
  }

  const today = () => new Date(now()).toISOString().slice(0, 10);

  /**
   * One open card per problem key is enough, today's or an older one, and a restart does not change that:
   * the rule reads the database, never the memory. A card closed today is not reopened the same day.
   */
  function investigated(p: Problem, boardId: string): boolean {
    const keyAt = INVESTIGATION_KEY.length + "YYYY-MM-DD:".length + 1;
    return !!db.query("SELECT 1 FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND substr(claude_task_id, ?) = ? AND ((status != 'done' AND COALESCE(archived, 0) = 0) OR substr(created_at, 1, 10) = ?)")
      .get(boardId, `${INVESTIGATION_KEY}%`, keyAt, p.cardKey ?? p.key, today());
  }

  /** Investigation cards (any kind) opened on `day`: what the cap counts. */
  const openedToday = (boardId: string, day: string): number =>
    (db.query("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND substr(created_at, 1, 10) = ?")
      .get(boardId, `${INVESTIGATION_KEY}%`, day) as { n: number }).n;

  /** One investigation card for this key, within the day's cap. */
  function investigate(p: Problem, inv: InvestigationSettings): CureOutcome {
    if (!inv.boardId) return "off";
    const day = today();
    if (investigated(p, inv.boardId)) return "skipped";
    const cardKey = p.cardKey ?? p.key;
    // A closed investigation of a wait (a chain, a parent, a full machine) does not start an agent again:
    // the recurrence is written on the card that was closed.
    if ((RECURRING_WAITS as ReadonlySet<string>).has(p.cause)) {
      const closed = db.query("SELECT id FROM tasks WHERE project_id = ? AND fingerprint = ? ORDER BY created_at DESC LIMIT 1")
        .get(inv.boardId, `${INVESTIGATION_KEY}${cardKey}`) as { id: string } | null;
      if (closed) {
        svc.addComment({ taskId: closed.id, author: "topics-check", kind: "service", once: true, replaces: "Ricomparso:", content: `Ricomparso: la card ${p.taskId} è di nuovo ferma per lo stesso motivo. Nessun agente nuovo.` }); // allow-italian: board comment
        return "skipped";
      }
    }
    const opened = openedToday(inv.boardId, day);
    if (opened >= inv.perDay) {
      // The cap is in the report only: a line on the card was noise on cards in review.
      return "capped";
    }
    const text = `Verifica: ${p.cause === "bounce" ? BOUNCE_TEXT : CAUSE_TEXT[p.cause]}`; // allow-italian: board card title
    const description = `Problema ${cardKey}: la card ${p.taskId} resta rossa nella Verifica e la cura nota non c'è o non l'ha tolta.`; // allow-italian: board card body
    // Same gate as every automatic birth. Two different problems stay two cards (`investigated` already keys
    // on the problem), so the title fold is off and the gate only checks the card is a monitored cause.
    const gate = gateAutomationCard(svc, {
      projectId: inv.boardId, text, description, createdBy: INVESTIGATION_CREATOR, fingerprint: `${INVESTIGATION_KEY}${cardKey}`,
      idempotencyKey: `${INVESTIGATION_KEY}${day}:${cardKey}`, allowDuplicate: true,
    });
    if (gate.kind === "merged") return "skipped";
    const card = svc.create({
      projectId: inv.boardId, status: "backlog", idempotencyKey: `${INVESTIGATION_KEY}${day}:${cardKey}`,
      text, description, createdBy: INVESTIGATION_CREATOR, fingerprint: `${INVESTIGATION_KEY}${cardKey}`,
    });
    note(p.taskId, `Indagine aperta: card ${card.id}.`); // allow-italian: board comment
    return "investigated";
  }

  /**
   * The card of a red daily reading: it takes the investigation board, the `topics-check:` key prefix and the
   * day's cap like any investigation card, so it can never be a second path to an unbounded stream of cards.
   */
  function openDaily(inv: InvestigationSettings, title: string, body: string): { outcome: "opened" | "capped" | "off"; cardId: string | null } {
    if (!inv.boardId) return { outcome: "off", cardId: null };
    const day = today();
    const opened = openedToday(inv.boardId, day);
    if (opened >= inv.perDay) return { outcome: "capped", cardId: null };
    // Same cause key every day: a red reading that comes back reopens its card instead of opening a new one.
    const fingerprint = `${INVESTIGATION_KEY}daily:${title}`;
    const gate = gateAutomationCard(svc, { projectId: inv.boardId, text: title, description: body, createdBy: INVESTIGATION_CREATOR, fingerprint });
    if (gate.kind === "merged") return { outcome: "opened", cardId: gate.task.id };
    const card = svc.create({ projectId: inv.boardId, status: "backlog", idempotencyKey: `${INVESTIGATION_KEY}${day}:daily`, text: title, description: body, createdBy: INVESTIGATION_CREATOR, fingerprint });
    deps.emit(card);
    return { outcome: "opened", cardId: card.id };
  }

  /**
   * The cure card of a red performance voice: one card per key, straight into Todo (it touches the product in use).
   * The fingerprint is the key, so a voice that comes back reopens its card; the day's cap counts it like any other.
   */
  function openPerf(inv: InvestigationSettings, f: { key: string; title: string; body: string }): { outcome: "opened" | "capped" | "off"; cardId: string | null } {
    if (!inv.boardId) return { outcome: "off", cardId: null };
    const day = today();
    const fingerprint = `${INVESTIGATION_KEY}${f.key}`;
    const gate = gateAutomationCard(svc, { projectId: inv.boardId, text: f.title, description: f.body, createdBy: INVESTIGATION_CREATOR, fingerprint });
    if (gate.kind === "merged") return { outcome: "opened", cardId: gate.task.id };
    if (openedToday(inv.boardId, day) >= inv.perDay) return { outcome: "capped", cardId: null };
    const card = svc.create({ projectId: inv.boardId, status: "todo", idempotencyKey: `${INVESTIGATION_KEY}${day}:${f.key}`, text: f.title, description: f.body, createdBy: INVESTIGATION_CREATOR, fingerprint });
    deps.emit(card);
    return { outcome: "opened", cardId: card.id };
  }

  return {
    openDaily,
    openPerf,
    /** One round over the last sample. A failure on one problem never stops the others. */
    run(sample: Sample, t: Thresholds, inv: InvestigationSettings): CureReport[] {
      // First the silent machines leave the chosen ones: the per-card cures below then see the board as it is now.
      const reports: CureReport[] = [];
      try { reports.push(...silentNodes.run(sample, t)); } catch (err) { console.warn("[topics-check] silent-node cure failed:", err instanceof Error ? err.message : err); }
      // A card the silent-node cure just detached is already cured: the offline/seats problem the sample saw
      // for it is stale, and must not open an investigation.
      const detached = new Set(reports.filter((r) => r.key.startsWith("silent-node:card:")).map((r) => r.key.slice("silent-node:card:".length)));
      const seen = new Set<string>();
      const problems: { p: Problem; state: CardState }[] = [];
      for (const raw of problemsOf(sample, t, curedAtOf(sample))) {
        if (detached.has(raw.taskId) && (raw.cause === "offline" || raw.cause === "seats" || raw.cause === "hung-node")) continue;
        // A working card with no open run is shown in the voice and left where it is: a live agent may hold it.
        if (raw.cause === "working-idle") continue;
        // A floor that no longer holds (measured now) is not the reason this card waits: no investigation about it.
        if (raw.cause === "resources" && deps.resourceFloorActive && !deps.resourceFloorActive()) continue;
        // The Mac really is short of memory: nothing to fix, the card starts when memory comes back. One line says so.
        const silence = raw.cause === "memory" ? deps.memorySilence?.() : null;
        if (silence) {
          if (!reports.some((r) => r.note === silence)) reports.push({ key: raw.key, outcome: "skipped", note: silence });
          continue;
        }
        const read0 = read(raw.taskId);
        // A bounce is only a problem for a card that is still waiting in todo.
        if (!read0 || read0.awaitsCi || (raw.cause === "bounce" && read0.task.status !== "todo")) continue;
        // The round runs its proofs between sampling and curing. The card may have recorded its own wait since.
        if (raw.cause === "resources" && hasRecordedTodoWait(read0.task.status, read0.task.dispatchState, read0.task.dispatchError)) continue;
        // A machine the system's own last move chose is not a person's pin: the bounce cure may take it back.
        const state = raw.cause === "bounce" && read0.personPin && systemPlaced(read0.task) ? { ...read0, personPin: false } : read0;
        // A hung node is one problem for the node, however many cards sit on it.
        // The memory and the disk/RAM floors are the machine's, not the card's: one problem per machine (queued cards carry no pin, so they share "local").
        // The green cards nobody lands are one problem: whoever takes the card goes through the whole review column.
        const key = raw.cause === "green-unqueued" ? raw.cause
          : raw.cause === "hung-node" && state.task.machineId ? `hung-node:${state.task.machineId}`
          : raw.cause === "memory" || raw.cause === "resources" ? `${raw.cause}:${state.task.machineId ?? "local"}`
          : raw.key;
        if (seen.has(key)) continue;
        seen.add(key);
        const parent = raw.cause === "parent-idle" ? state.task.parentTaskId : null;
        problems.push({ p: { ...raw, key, cardKey: parent ? `parent-idle:${parent}` : undefined }, state });
      }
      for (const k of cured) if (!seen.has(k)) cured.delete(k);
      for (const { p, state } of problems) {
        try {
          // An open breaker is the cure at work: wait for it. Only a node still hung after it closed is investigated.
          if (p.cause === "hung-node" && state.task.machineId && breaker.isOpen(state.task.machineId)) { reports.push({ key: p.key, outcome: "skipped" }); continue; }
          // A spent plan is a decision for a person (change the board's model or the account): no cure exists and an
          // investigation card cannot make one, so it would only stay red. The queued chip already says what to do.
          // Spent dispatch attempts are the same kind of decision: the dispatcher parked the card on purpose with
          // «Rimettilo in Todo» on its thread, and requeueing it here would defeat the retry cap. Only a person
          // decides whether it gets new attempts; an investigation card about it would only stay red.
          // The same holds for a card on no project: which project it belongs to is a person's call.
          if (p.cause === "plan" || p.cause === "attempts" || p.cause === "no-project") { reports.push({ key: p.key, outcome: "skipped" }); continue; }
          // A problem with its card open still gets its cure, once: that card is where the cure gets fixed, and a
          // cure it fixed must run to clear the red. Skipping it while the card was open left the cure unable to
          // act until the card was closed, so the card stayed red and its fix could never be seen working
          // (card 4d798b0b). `cured` keeps the try to one per streak (and per server start, i.e. per deploy).
          const open = !!inv.boardId && investigated(p, inv.boardId);
          if (!cured.has(p.key) && cure(p, state)) { cured.add(p.key); reports.push({ key: p.key, outcome: "cured" }); continue; }
          if (open) { reports.push({ key: p.key, outcome: "skipped" }); continue; }
          const outcome = investigate(p, inv);
          // An investigated or capped problem keeps its cure marked as tried: otherwise the next round cures it
          // again (a curable card would be moved every other round) and the self-check row shows the cap only half
          // the time. With no board ("off") nothing waits on a card, so the cure is tried again the next round.
          if (outcome === "off") cured.delete(p.key);
          reports.push({ key: p.key, outcome });
        } catch (err) {
          console.warn("[topics-check] cure failed:", p.key, err instanceof Error ? err.message : err);
          reports.push({ key: p.key, outcome: "skipped" });
        }
      }
      return reports;
    },
  };
}
