/**
 * WHO DOES EACH STEP, and "I'll take it" / "Give it back to the AI"
 * (KANBAN-RECON-03, 04). Two doors:
 *
 *   - the board's, for a person. Anything that hands a step to the AI needs the
 *     person's verified gesture; handing it to a person only needs the interface.
 *   - the session's, for a chat acting on the words a person typed in it: it can
 *     only ever set `person`, and the quoted sentence stays on the card.
 */
import type { AppContext } from "../types";
import type { TaskDispatcher } from "../services/task-dispatcher";
import type { Task, TaskService } from "../services/tasks";
import { isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { spawnCapped } from "../services/ci-evidence";
import {
  boardChoices, cardChoice, cardOwners, giveCardBack, isHeld, readOwnership, setBoardChoice, setCardChoice, setReviewOk, takeCard,
} from "../services/step-owners";
import { isStep, isStepOwner, type Step, type StepOwner } from "../../shared/step-owners";
import { HAND_BACK_NOTE_PREFIX } from "../../shared/step-owner-notes";
import type { StopCause } from "../lib/abort-cause";
import type { TasksRouterOpts } from "./tasks-opts";

const QUOTE_MAX = 300;
const STEP_WORDS: Record<Step, string> = { work: "il lavoro", review: "la revisione", approval: "l'approvazione", conflict: "i conflitti" }; // allow-italian: user-facing board note
const OWNER_WORDS: Record<StepOwner, string> = { ai: "l'AI", person: "una persona", ai_ask: "l'AI, che poi chiede" }; // allow-italian: user-facing board note

export interface OwnerRouteDeps {
  ctx: AppContext;
  dispatcher: TaskDispatcher | undefined;
  opts: Pick<TasksRouterOpts, "taskCheckoutRef"> | undefined;
  matchRoute: AppContext["matchRoute"];
  json: AppContext["json"];
  readJSON: AppContext["readJSON"];
  broadcastToAll: AppContext["broadcastToAll"];
  svc: TaskService;
  fail: (e: unknown) => Response;
  cutLiveTurn: (t: { id: string; assignedTopicId: string | null; dispatchState: string | null }, reason: string, cause: StopCause) => boolean;
  capturaConsegna: (taskId: string) => Promise<boolean>;
}

export function createOwnerActions(deps: OwnerRouteDeps) {
  const { ctx, svc, dispatcher, broadcastToAll } = deps;
  const db = ctx.db;

  const fresh = (projectId: string, taskId: string): Task => svc.get(taskId, { projectId })!.task;
  const announce = (projectId: string, taskId: string): Task => {
    const task = fresh(projectId, taskId);
    broadcastToAll({ type: "task:updated", projectId, task });
    return task;
  };
  const note = (projectId: string, taskId: string, content: string): void => {
    try { svc.addComment({ taskId, projectId, author: "system", kind: "service", content }); } catch { /* the change stands without its line */ }
  };
  const quoted = (quote: string | null): string => (quote ? ` Dalla chat: «${quote}».` : ""); // allow-italian: user-facing board note

  /** Stops the live turn and leaves the card, its topic and its files exactly where they are. */
  function stopTurn(task: Task, reason: string): void {
    // A run on another machine is not a local turn: it is cancelled there.
    void dispatcher?.cancelRemoteRun?.(task.id)?.catch((err) => console.warn(`[owners] remote run of ${task.id} not cancelled:`, err));
    if (task.status !== "in_progress" && task.status !== "todo") return;
    deps.cutLiveTurn(task, reason, "user");
    dispatcher?.onLeaveTodo(task.id);
    if (task.dispatchState) {
      try { svc.setDispatchState({ taskId: task.id, state: null }); } catch { /* the chip follows the next pass */ }
    }
  }

  function take(projectId: string, task: Task, actor: string, quote: string | null): Task {
    if (!isHeld(db, task.id)) {
      takeCard(db, task.id, { actor, quote });
      // The hold is written first: the aborted turn's end finds the card taken and does not resume it.
      stopTurn(task, "card taken by a person");
      note(projectId, task.id, `Presa in mano da una persona: nessuna automazione tocca la card finché non la ridà all'AI. Il lavoro già fatto, i file e la conversazione restano.${quoted(quote)}`); // allow-italian: user-facing board note
    }
    return announce(projectId, task.id);
  }

  function setStep(projectId: string, task: Task, step: Step, owner: StepOwner | null, actor: string, quote: string | null): Task {
    if (cardChoice(db, task.id, step) === owner) return task;
    const workBefore = cardOwners(db, task.id, svc.getBoardSettings(projectId).dispatchAutoMerge).work;
    setCardChoice(db, task.id, step, owner, { actor, quote });
    note(projectId, task.id, `Per ${STEP_WORDS[step]} ora ${owner ? `decide ${OWNER_WORDS[owner]}` : "vale la scelta della board"}.${quoted(quote)}`); // allow-italian: user-facing board note
    // The work handed back to the AI on a card nobody is working: it goes on from where it is.
    if (step === "work" && workBefore === "person") carryOn(projectId, task.id, `Il lavoro torna all'AI.`); // allow-italian: user-facing board note
    return announce(projectId, task.id);
  }

  /** What the person did while the card was theirs: their commits and comments, for the agent. */
  async function handBackBrief(task: Task, since: string | null): Promise<string> {
    const lines: string[] = [];
    try {
      const ref = await deps.opts?.taskCheckoutRef?.(task.id);
      if (ref && since) {
        const log = await spawnCapped(["git", "log", `--since=${since}`, "--max-count=20", "--format=%h %an: %s"], ref.cwd);
        const dirty = await spawnCapped(["git", "status", "--porcelain"], ref.cwd);
        if (log.code === 0 && log.out.trim()) lines.push("Modifiche salvate nel frattempo:", ...log.out.trim().split("\n").map((l) => `- ${l}`)); // allow-italian: user-facing board note
        if (dirty.code === 0 && dirty.out.trim()) lines.push("Nei file ci sono modifiche non ancora salvate: controllale prima di toccare."); // allow-italian: user-facing board note
      }
    } catch { /* no checkout to read: the thread still says what happened */ }
    const comments = (svc.get(task.id)?.comments ?? [])
      .filter((c) => c.author === "user" && c.kind === "comment" && (!since || c.createdAt >= since));
    if (comments.length) lines.push("Commenti della persona:", ...comments.slice(-10).map((c) => `- ${c.content.slice(0, 500)}`)); // allow-italian: user-facing board note
    return lines.length ? lines.join("\n") : "Nessuna modifica né commento nuovo nel frattempo."; // allow-italian: user-facing board note
  }

  /** Puts an open card with no live turn back on its way. */
  function carryOn(projectId: string, taskId: string, message: string): void {
    if (!dispatcher || svc.agentBarred(taskId)) return;
    const task = fresh(projectId, taskId);
    if (task.status === "todo") dispatcher.onEnterTodo(projectId, taskId);
    else if (task.status === "in_progress" && task.assignedTopicId) {
      void dispatcher.resume(taskId, message, { origin: { kind: "person" } }).catch((err) => console.warn(`[owners] resume of ${taskId} failed:`, err));
    } else if (task.status === "in_progress") {
      try {
        svc.update({ taskId, actor: "human", by: "system", projectId, patch: { status: "todo" } });
        dispatcher.onEnterTodo(projectId, taskId);
      } catch (err) { console.warn(`[owners] ${taskId} not requeued:`, err); }
    }
  }

  async function giveBack(projectId: string, task: Task, actor: string): Promise<Task | null> {
    const since = readOwnership(db, [{ id: task.id, project_id: projectId }], () => false).get(task.id)?.hold?.at ?? null;
    const brief = await handBackBrief(task, since);
    if (!giveCardBack(db, task.id, { actor })) return null;
    const message = `${HAND_BACK_NOTE_PREFIX} Riparti da quello che trovi, non da capo.\n${brief}`; // allow-italian: user-facing board note
    note(projectId, task.id, message);
    // A delivery in review may have moved: read its commit again, so the next step starts from it.
    if (task.status === "review") await deps.capturaConsegna(task.id).catch(() => false);
    carryOn(projectId, task.id, message);
    return announce(projectId, task.id);
  }

  return { take, setStep, giveBack, announce, fresh };
}

/** `undefined` = not one of these routes. */
export function createOwnerRoutes(deps: OwnerRouteDeps) {
  const { ctx, svc, matchRoute, json, readJSON, fail } = deps;
  const db = ctx.db;
  const actions = createOwnerActions(deps);
  const notFound = () => json({ error: "task not found", code: "not_found" }, 404);
  const badInput = (error: string) => json({ error, code: "invalid_input" }, 400);

  return async function ownerRoutes(req: Request, pathname: string, method: string): Promise<Response | undefined> {
    const board = matchRoute(pathname, "/api/boards/:projectId/step-owners");
    if (board && (method === "GET" || method === "PUT")) {
      try {
        const projectId = board.projectId;
        if (method === "PUT") {
          // Read before the check: the signature covers the body's digest.
          const body = (await readJSON(req)) as { step?: unknown; owner?: unknown } | null;
          if (!(await isVerifiedPerson(req, db))) return json(personOnlyBody("changing who does a step on a board"), 403);
          if (!isStep(body?.step) || !(body.owner === null || isStepOwner(body.owner))) return badInput("send { step, owner } (owner: ai, person, ai_ask or null)");
          const { step, owner } = body as { step: Step; owner: StepOwner | null };
          // `approval` ai/person IS the board's merge switch: one setting, not two.
          if (step === "approval" && owner !== "ai_ask" && owner !== null) svc.updateBoardSettings(projectId, { dispatchAutoMerge: owner === "ai" });
          setBoardChoice(db, projectId, step, owner);
          deps.broadcastToAll({ type: "board:settings", projectId, settings: svc.getBoardSettings(projectId) });
        }
        return json({ choices: boardChoices(db, projectId), autoMerge: svc.getBoardSettings(projectId).dispatchAutoMerge });
      } catch (e) { return fail(e); }
    }

    const m = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/step-owners");
    const takeRoute = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/take");
    const backRoute = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/give-back");
    const okRoute = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/review-ok");
    const hit = (method === "PUT" && m) || (method === "POST" && (takeRoute || backRoute || okRoute));
    if (hit) {
      try {
        const { projectId, taskId } = hit;
        const got = svc.get(taskId, { projectId });
        if (!got) return notFound();
        const task = got.task;
        if (takeRoute) {
          if (!isPersonByInterface(req, db)) return json(personOnlyBody("taking a card"), 403);
          if (task.status === "done") return json({ error: "the card is closed", code: "invalid_transition" }, 409);
          return json(actions.take(projectId, task, "user", null));
        }
        if (backRoute) {
          if (!(await isVerifiedPerson(req, db))) return json(personOnlyBody("giving a card back to the AI"), 403);
          const back = await actions.giveBack(projectId, task, "user");
          return back ? json(back) : json({ error: "nobody took this card", code: "invalid_transition" }, 409);
        }
        if (okRoute) {
          if (!(await isVerifiedPerson(req, db))) return json(personOnlyBody("clearing a review"), 403);
          if (task.status !== "review" || !task.deliveryCommit) return json({ error: "there is no delivered commit to clear", code: "invalid_transition" }, 409);
          setReviewOk(db, taskId, task.deliveryCommit);
          return json(actions.announce(projectId, taskId));
        }
        const body = (await readJSON(req)) as { step?: unknown; owner?: unknown } | null;
        if (!isStep(body?.step) || !(body.owner === null || isStepOwner(body.owner))) return badInput("send { step, owner } (owner: ai, person, ai_ask or null)");
        const { step, owner } = body as { step: Step; owner: StepOwner | null };
        // Only `person` tightens; everything else can take `person` away.
        const allowed = owner === "person" ? isPersonByInterface(req, db) : await isVerifiedPerson(req, db);
        if (!allowed) return json(personOnlyBody("changing who does a step"), 403);
        return json(actions.setStep(projectId, task, step, owner, "user", null));
      } catch (e) { return fail(e); }
    }
    return undefined;
  };
}

/**
 * The chat's door: "I'll do this one" typed by a person. It can only set
 * `person` (one step, or the whole card), and the sentence is required.
 */
export async function handCardToPerson(
  deps: OwnerRouteDeps, req: Request, projectId: string, taskId: string,
): Promise<Response> {
  const { svc, json, readJSON, fail } = deps;
  try {
    const body = (await readJSON(req)) as { quote?: unknown; step?: unknown; owner?: unknown } | null;
    const quote = typeof body?.quote === "string" ? body.quote.trim().slice(0, QUOTE_MAX) : "";
    if (!quote) return json({ error: "quote is required: the person's own words asking to do it themselves", code: "invalid_input" }, 400);
    if (body?.owner !== undefined && body.owner !== "person") {
      return json({ error: "a chat can only hand a step to the person: giving it back to the AI is the person's, from the card", code: "person_only" }, 403);
    }
    if (body?.step !== undefined && !isStep(body.step)) return json({ error: "step must be work, review, approval or conflict", code: "invalid_input" }, 400);
    const got = svc.get(taskId, { projectId });
    if (!got) return json({ error: "task not found", code: "not_found" }, 404);
    if (got.task.status === "done") return json({ error: "the card is closed", code: "invalid_transition" }, 409);
    const actions = createOwnerActions(deps);
    const actor = "user:chat";
    if (body?.step === undefined) return json(actions.take(projectId, got.task, actor, quote));
    return json(actions.setStep(projectId, got.task, body.step as Step, "person", actor, quote));
  } catch (e) { return fail(e); }
}
