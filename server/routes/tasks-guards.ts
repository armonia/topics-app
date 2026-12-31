/**
 * Request guards of the tasks routes: attachments, session resolution, review and fan-out gates.
 */
import { allowedMedia } from "../lib/allowed-media";
import { refuseArchived } from "./tasks-archived";
import { resolveReservedAskClasses } from "../services/app-settings";
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { TASK_STATUSES, type TaskStatus } from "../../shared/board";
import { AGENT_AUTHOR, AGENT_AUTHOR_PREFIX } from "../../shared/comment-author";
import { sessionProof } from "../lib/session-token";
import { topicsHome } from "../services/daemon-state";
import { isPreviewablePath } from "../../shared/media-kind";
import { isBlankLikeImage } from "../services/image-shape";
import { parseTaskPatch, unapplicableFieldsBody, checkConstraintBody, type FieldRead } from "./task-patch";
import { getTerminalSessionById } from "./terminal";
import { AUTO_PROJECT_ID, projectIdForPath, TaskServiceError, UNASSIGNED_PROJECT_ID, type Task } from "../services/tasks";
import { clampLegMs } from "../services/checks-gate";
import { readPrChecksNow, type PrChecksNow } from "../services/pr-checks-reread";
import type { CheckRun } from "../services/review-checks";
import { type TaskAttempt } from "../services/task-attempts";
import { getEligibleGlobalOrchestratorSessionBySessionKey, isGlobalOrchestratorSession } from "../services/global-orchestrator-session";
import { ERROR_STATUS, captureWithin, announceDelivery, emitReviewReadyEdge, requestCardProcessStop } from "./tasks-shared";
import type { TasksCore, TasksLate } from "./tasks-scope";
import { createReviewDeliveryGate, DELIVERY_STEP_TIMEOUT_MS } from "./tasks-delivery-gate";

export function createTasksGuards(core: TasksCore, late: TasksLate) {
  const { ctx, opts, svc, attempts, db, json, broadcastToAll, getTopicBySessionKey, isPathAllowed, dispatcher } = core;
  const { afterDelivery } = late;
  const triggerUrlProbe: TasksLate["triggerUrlProbe"] = (...args) => late.triggerUrlProbe(...args);
  const captureDelivery: TasksLate["captureDelivery"] = (...args) => late.captureDelivery(...args);

  const { reviewDeliveryGate } = createReviewDeliveryGate(core, late);

  const filterMedia = (raw: unknown): string[] | undefined => allowedMedia(raw, isPathAllowed);

  /**
   * Il valore da scrivere in `previewImage`, o il MOTIVO del rifiuto. Due
   * cancelli, non uno:
   *
   *  · il PATH, come per ogni allegato (`filterMedia`, allowlist di sicurezza);
   *  · il TIPO — deve esistere un elemento che lo mostri. `PREVIEW_RULE` ne
   *    ammette tre (screenshot .png, video, diagramma .svg) e questa è la stessa
   *    frontiera vista dal rendering.
   *
   * Il secondo mancava, ed è così che un `.pdf` è diventato l'anteprima di una
   * card: passava l'allowlist, arrivava al ramo `<img>` del client e si vedeva
   * un'icona rotta. Il 200 diceva «consegnato», la card non mostrava niente.
   *
   * Stringa vuota = azzera (gesto esplicito, resta valido).
   */
  function acceptPreview(raw: unknown): FieldRead {
    if (raw === null) return { ok: true, value: null }; // azzera, come la stringa vuota
    if (typeof raw !== "string") return { ok: false, reason: "atteso il path (string) di uno screenshot, video o diagramma" };
    if (raw.trim() === "") return { ok: true, value: "" };
    if (!filterMedia([raw])?.length) {
      return { ok: false, reason: "path outside the allowed folders (~/.topics/media, the app data media folder, workspace)" };
    }
    if (!isPreviewablePath(raw)) {
      return { ok: false, reason: "extension not previewable: it takes a .png/.jpg, a video or an .svg" };
    }
    // IL DEFAULT E' LA COSA VERA, non un si'.
    //
    // Il seam esiste perche' un test possa dire «fingi che ci sia»; il suo
    // valore di riposo pero' deve restare `existsSync`, altrimenti qualunque
    // AppContext costruito senza quel campo perde il cancello SENZA dirlo — e
    // un cancello che sparisce in silenzio e' peggio di uno che non c'e' mai
    // stato. Con `?? (() => true)` bastava dimenticare una riga di cablaggio
    // per tornare al difetto di partenza: una card che punta a un'anteprima
    // cancellata e una PATCH che risponde 200.
    const checkExists = ctx.fileExistsSync ?? existsSync;
    if (!checkExists(raw)) {
      return { ok: false, reason: `file not found on disk: ${raw}` };
    }
    // A BLANK IMAGE IS NOT EVIDENCE, and this gate holds even on an explicit
    // gesture. The shape gate below was removed BECAUSE the crop already does
    // its job — but a flat, uniform image has no job left for the crop to do:
    // no layout choice makes an empty screenshot show the work. `isBlankLikeImage`
    // is the same measured floor already used for the auto-captured path
    // (`preview-manager.ts`); a card that could not be measured (unknown
    // format, unreadable header) still passes, same as every other gate here.
    try {
      const shape = ctx.imageShapeOf?.(raw);
      if (
        shape &&
        isBlankLikeImage({
          bytes: statSync(raw).size,
          width: shape.width,
          height: shape.height,
          vector: shape.vector,
        })
      ) {
        return { ok: false, reason: "image is blank (flat colour): not evidence of the work" };
      }
    } catch { /* unreadable ⇒ same as unmeasurable: promote, do not block */ }
    // NIENTE CANCELLO SULLA FORMA, e la ragione e' una misura.
    //
    // Ci avevo messo un terzo cancello: un'anteprima piu' alta che larga occupa
    // la card e spinge giu' il testo (misurato il 17/08: 255x397 alta 330px su
    // una card di 798). Il fatto e' vero, il rimedio era sbagliato, e l'ha
    // detto la suite - due tentativi, due rossi su `board-preview-cap.spec.ts`.
    //
    // Il riquadro della card RITAGLIA, sempre: `object-cover object-top` con
    // `max-h-[70cqw]`. Quella spec dichiara il contratto («il tetto taglia, non
    // deforma») e tiene apposta fra i casi buoni una quadrata E una 900x1800,
    // col commento «quella che il tetto deve tagliare». Rifiutarle qui vorrebbe
    // dire che la porta manuale non crede a cio' che la card fa un layer piu'
    // in la'.
    //
    // Il rifiuto per forma resta dov'era gia': nella promozione AUTOMATICA
    // (`tooTallForCard`), che sceglie da sola cosa mettere sulla card e nel
    // dubbio non sceglie. Qui c'e' un gesto esplicito - qualcuno dice «voglio
    // QUESTA» - e la risposta giusta e' mostrarla ritagliata, non rifiutarla.
    //
    // Cio' che ho sbagliato a fare qui e' documentato in
    // `shared/board.ts:PREVIEW_CARD_MAX_RATIO`.
    return { ok: true, value: raw };
  }

  /**
   * Lo SCATTO della consegna (`deliveryBranch` / `deliveryCommit`) non si
   * riscrive da una PATCH: torna la risposta 400 da restituire, o `null` se la
   * richiesta non lo tocca.
   *
   * È la descrizione di ciò che il reviewer ha guardato prima di cliccare «Landa
   * su main», e la deriva fra quello scatto e la punta del ramo è precisamente
   * ciò che il land mette nel thread — poterlo correggere vorrebbe dire
   * cancellare l'unica prova che le due cose differiscono.
   *
   * Ma un campo non applicabile va RIFIUTATO, non ignorato. Qui la PATCH
   * rispondeva 200 senza spostare niente (seconda occorrenza dello stesso
   * difetto, dopo `parentTaskId` sulla card `b06bb837`), e chi la chiamava per
   * «dire alla card che il ramo è andato avanti» credeva di esserci riuscito.
   * Serviva a un solo scopo, e quello scopo non esiste più: il land riallinea il
   * ramo su main da sé e pubblica la PUNTA quando il commit registrato è un suo
   * antenato. Una porta sola per tutte e due le PATCH (l'umana e quella degli
   * agenti): un campo rifiutato da una e ingoiato dall'altra è di nuovo il 200
   * muto, da un'altra parte.
   */
  function rejectDeliveryPatch(body: any): Response | null {
    const touched = ["deliveryCommit", "delivery_commit", "deliveryBranch", "delivery_branch"]
      .filter((k) => body?.[k] !== undefined);
    if (touched.length === 0) return null;
    return json({
      error:
        `${touched.join(", ")}: the delivery snapshot is not edited from here. It is what the reviewer ` +
        "approved, and the distance between it and the tip of the branch is information, not an error to " +
        "correct. If the branch moved on, or sits behind main, press \"Land on main\" again: the land " +
        "realigns the branch by itself and publishes the tip, saying in the thread what it realigned.",
      code: "invalid_input",
    }, 400);
  }

  /**
   * Resolve the board project id + the ACTOR behind a session key. Works for
   * BOTH a chat topic bound to a project and a Claude terminal tab (which has a
   * cwd but no chat topic). A chat with no project folder gets the board of
   * the cards without a project; null only when no such session exists.
   * `topicId` (chat sessions only) feeds the "own steps" carve-out: it lets the
   * service recognise subtasks of the task dispatched to THIS agent.
   *
   * ONE field, not two. This used to hand out a separate `author`, the topic
   * NAME, on the theory that a name is what reads well above a comment. For a
   * dispatched agent the topic name is the task title cut at 60 characters
   * (`task-dispatcher.ts`: `name: task.text.slice(0, 60)`), so what landed in
   * `task_comments.author` was half a sentence, and the card tooltip printed it
   * where a speaker's name belongs. The identity is the durable thing to store;
   * the label is derived when it is read (`shared/comment-author.ts`).
   */
  function resolveSession(sessionKey: string): { projectId: string; actor: string; topicId: string | null } | null {
    // The registry-backed coordinator never gains the ordinary session surface,
    // even if a stale/manual data mutation managed to add a project path. Its
    // only cross-board authority is the narrow wrapper below; this prevents a
    // special session from becoming a second project-scoped task principal.
    if (isGlobalOrchestratorSession(db, sessionKey)) return null;
    const topic = getTopicBySessionKey(sessionKey);
    if (topic?.projectPath) {
      // A dispatched agent's board is the board of the task bound to its topic,
      // NOT the topic's cwd: a catch-all ("generale") task runs in a per-task
      // private dir (<app data>/workspace/tasks/<id8>) that maps to no real
      // board, so cwd-derived scoping 404s every one of the agent's own task
      // ops. When the topic carries a bound task, scope to THAT board.
      const boundProject = topic.id ? svc.boardProjectForTopic(topic.id) : null;
      const projectId = boundProject ?? projectIdForPath(topic.projectPath);
      return {
        projectId,
        actor: topic.id ? `${AGENT_AUTHOR_PREFIX}${topic.id}` : AGENT_AUTHOR,
        topicId: topic.id ?? null,
      };
    }
    const term = getTerminalSessionById(sessionKey);
    if (term?.cwd) {
      // A terminal tab has no topic, so the actor is the session itself.
      return {
        projectId: projectIdForPath(term.cwd),
        actor: `${AGENT_AUTHOR_PREFIX}${sessionKey.slice(0, 16)}`,
        topicId: null,
      };
    }
    // KANBAN-143: a real chat with no project folder (a coordinator living in
    // the home, a reminder mirror) works the board of the cards WITHOUT a
    // project instead of being refused. Its own bound card, if any, still wins.
    // An unknown session key stays unbound.
    if (topic) {
      const boundProject = topic.id ? svc.boardProjectForTopic(topic.id) : null;
      return {
        projectId: boundProject ?? UNASSIGNED_PROJECT_ID,
        actor: topic.id ? `${AGENT_AUTHOR_PREFIX}${topic.id}` : AGENT_AUTHOR,
        topicId: topic.id ?? null,
      };
    }
    return null;
  }

  /**
   * The global board coordinator is an ordinary, unbound Topic. Its cross-board
   * authority does not come from its title, path, or an MCP policy: this
   * registry lookup is the sole role gate. Keep this separate from
   * `resolveSession`, which intentionally remains project-bound for every
   * ordinary session route below.
   */
  function resolveGlobalOrchestratorSession(sessionKey: string): { actor: string; topicId: string } | null {
    // The raw registry identity deliberately still blocks ordinary session
    // routes above. This *capability* route is stricter: a manually corrupted
    // bound/non-Codex row must not retain cross-board authority either.
    const registered = getEligibleGlobalOrchestratorSessionBySessionKey(db, sessionKey);
    if (!registered) return null;
    return {
      actor: `${AGENT_AUTHOR_PREFIX}${registered.topicId}`,
      topicId: registered.topicId,
    };
  }

  /**
   * The session a request speaks AS, which is not the session its URL names
   * (`lib/session-token.ts`, card cedadfc6). Every write below signs with the
   * returned actor and topic, never with `resolveSession`'s directly:
   *  - the session's token: the session itself;
   *  - someone else's token: 403, a forged signature is refused, not rewritten;
   *  - no token: an anonymous agent with no topic, so no comment, status row,
   *    step provenance or own-steps carve-out is credited to the topic in the
   *    path. The board scope stays the URL's: that is where, not who.
   */
  function provenSession(
    req: Request,
    sessionKey: string,
  ): { projectId: string; actor: string; topicId: string | null } | Response {
    const sess = resolveSession(sessionKey);
    if (!sess) return json({
      error: "session is not bound to a project: this chat has no project folder, so it has no board. Open a project first (open_project with the project name) and retry; the cards then land on that project's board.",
      code: "no_project",
    }, 400);
    const proof = sessionProof(req, topicsHome(), sessionKey);
    if (proof === "invalid") return sessionTokenRefusal();
    if (proof === "absent") return { projectId: sess.projectId, actor: AGENT_AUTHOR, topicId: null };
    return sess;
  }

  function sessionTokenRefusal(): Response {
    return json({
      error: "the session token does not belong to this session: an agent can only act as its own session",
      code: "session_token_mismatch",
    }, 403);
  }

  /**
   * The coordinator's cross-board surface is a capability, not a signature: a
   * caller that cannot prove it IS the registered coordinator gets nothing, so
   * here a missing token is a refusal too.
   */
  function provenGlobalOrchestrator(req: Request, sessionKey: string): { actor: string; topicId: string } | Response {
    const registered = resolveGlobalOrchestratorSession(sessionKey);
    if (!registered) {
      return json({ error: "global orchestrator session required", code: "global_orchestrator_required" }, 403);
    }
    if (sessionProof(req, topicsHome(), sessionKey) !== "valid") return sessionTokenRefusal();
    return registered;
  }

  /**
   * Global reads/mutations start from the task id and discover its board in
   * storage. A caller never supplies a project id for this path, so it cannot
   * turn a task id into cross-board authority by changing a request field.
   */
  function resolveGlobalTask(taskId: string) {
    const got = svc.get(taskId);
    return got ? { got, projectId: got.task.projectId } : null;
  }

  /**
   * The only caller-selected board is the target for a new task. Accept a
   * board id only when it is the id derived from one of this host's known
   * project directories. In particular, do not route through the historical
   * auto/catch-all resolver: a coordinator must name a real board explicitly.
   */
  function resolveExplicitGlobalBoard(rawBoardId: unknown): string | null {
    if (typeof rawBoardId !== "string") return null;
    const boardId = rawBoardId.trim();
    if (!boardId || boardId === AUTO_PROJECT_ID || boardId === UNASSIGNED_PROJECT_ID) return null;

    let dirs: string[] = [];
    try { dirs = opts?.listProjectDirs?.() ?? []; } catch { return null; }
    for (const rawPath of dirs) {
      if (typeof rawPath !== "string" || !rawPath.startsWith("/")) continue;
      const projectPath = rawPath.replace(/\/+$/, "") || "/";
      // `generale` is the old catch-all, not an explicit durable board target.
      if (basename(projectPath).toLowerCase() === "generale") continue;
      const knownBoardId = projectIdForPath(projectPath);
      if (knownBoardId === boardId) return knownBoardId;
    }
    return null;
  }

  /** Reject fields outside the focused global tool contract instead of ignoring them. */
  function rejectUnexpectedGlobalFields(
    body: unknown,
    allowed: readonly string[],
  ): Response | null {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const unexpected = Object.keys(body as Record<string, unknown>).filter((key) => !allowed.includes(key));
    if (!unexpected.length) return null;
    return json({
      error: `global orchestrator does not accept: ${unexpected.join(", ")}`,
      code: "invalid_input",
    }, 400);
  }

  /**
   * `?status=` dal query string, SENZA `as any`.
   *
   * Il cast passava «in-progress» dritto al servizio, che lo metteva in un
   * `WHERE status = ?` dove non matcha niente: 200 con zero card. Una board
   * vuota è una risposta plausibilissima, quindi il refuso restava invisibile e
   * si andava a cercare il guasto nel dispatcher. Qui il dominio è chiuso e lo
   * sbaglio si dichiara — 400 con l'elenco degli stati veri. La stessa guardia
   * sta anche in `svc.list`, che è la porta comune: questa nomina il valore che
   * è arrivato dalla rete, quella copre chi il servizio lo chiama da dentro.
   */
  function asTaskStatus(raw: string | null | undefined): TaskStatus | undefined {
    if (!raw) return undefined;
    const found = TASK_STATUSES.find((s) => s === raw);
    if (!found) {
      throw new TaskServiceError("invalid_input", `stato "${raw}" inesistente: gli stati sono ${TASK_STATUSES.join(", ")}`);
    }
    return found;
  }

  function fail(e: unknown): Response {
    if (e instanceof TaskServiceError) return json({ error: e.message, code: e.code }, ERROR_STATUS[e.code] ?? 400);
    // Un valore fuori da un dominio chiuso è colpa di chi chiama, non del
    // server: 400, e con la regola detta a parole. Prima usciva 500 col testo
    // grezzo di SQLite (`CHECK constraint failed: priority BETWEEN 0 AND 4`),
    // che manda a cercare un guasto dove non c'è e si legge solo sapendo che
    // esiste un CHECK. Vedi `checkConstraintBody` in task-patch.ts.
    const violated = checkConstraintBody(e);
    if (violated) return json(violated, 400);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }

  /**
   * Gate del fan-out sulla superficie AGENTE.
   *
   * Mentre N tentativi lavorano in parallelo lo STESSO task, il task appartiene
   * al GIRO, non a un agente: chi lo muove in review, lo rinomina o lo parcheggia
   * parlerebbe a nome di tutti — e il primo dei cinque a farlo deciderebbe per gli
   * altri quattro, prima ancora che l'umano veda un confronto. Il kickoff dei
   * tentativi lo dice a parole; questo lo rende vero anche se il modello legge di
   * fretta. Niente va perso: il dispatcher raccoglie l'ultima prosa di OGNI
   * tentativo e la mette nel confronto che scrive alla chiusura.
   *
   * Zero effetto sul dispatch normale: righe in `task_attempts` esistono solo per
   * un fan-out (`launch()` non ne crea nessuna).
   */
  /**
   * THE PRE-REVIEW CHECKS GATE, for the gestures that close a card.
   *
   * Not a ban: `force` overrides it, and it is there for the cases where you
   * know the red is harmless (a command that is beside the point, a known
   * failing test). Its job is to make the exception a CHOICE instead of the
   * silent default.
   *
   * It is one function because the gestures are TWO and for months it guarded
   * one: the gate lived inside the `approve` branch while `POST …/land` queued
   * the merge without looking at anything. Landing CONTAINS the acceptance and
   * puts the branch on main on top of it, so the less reversible of the two was
   * the only one with no gate. On a review card with a branch it was the green
   * button, too.
   *
   * The sentence is written for whoever reads it from the board: it names the
   * normal road, not a field of the JSON body. `force: true` stays in the code
   * comment (where it serves an API caller) and out of the message (where the
   * reader has no way to pass it).
   */
  async function checksRedGate(projectId: string, taskId: string, force: unknown): Promise<Response | null> {
    if (force === true) return null;
    let cur: Task | undefined;
    // The watchdog must never be able to block an acceptance: if the read
    // throws, the gesture goes through.
    try { cur = svc.get(taskId, { projectId })?.task; } catch { return null; }
    if (cur?.checksState !== "fail") return null;
    let red: { name: string } | undefined = (cur.checks ?? []).find((r) => !r.ok);
    // THE STORED VERDICT IS A PHOTO OF AN OLDER COMMIT. Before refusing on it,
    // ask GitHub what the PR shows NOW: green lets the gesture through (and
    // the card carries the new verdict), red names the check that is red today.
    const branch = cur.deliveryBranch?.trim();
    if (branch) {
      const repo = await opts?.integrationRepo?.(taskId).catch(() => null);
      if (repo) {
        const now = await (opts?.readPrChecksNow ?? readPrChecksNow)(repo, branch).catch(() => ({ kind: "unknown" }) as PrChecksNow);
        if (now.kind === "green") {
          try {
            const row: CheckRun = { name: "pull request checks", cmd: "gh pr view --json statusCheckRollup", ok: true, code: 0, ms: 0, timedOut: false, tail: "every check of the pull request is green now" };
            const updated = svc.recordChecks({ taskId, state: "pass", commit: now.head ?? cur.checksCommit, runs: [row] });
            broadcastToAll({ type: "task:updated", projectId, task: updated });
          } catch { /* the gesture goes through either way */ }
          return null;
        }
        if (now.kind === "red") red = { name: now.name };
      }
    }
    return json({
      error:
        `the pre-review checks are RED${red ? ` (\`${red.name}\`)` : ""}. ` +
        "The normal road is to send it back to the agent; to accept it anyway use the card button that says \"anyway\".",
      code: "checks_failed",
    }, 409);
  }

  function fanOutGate(taskId: string, forbidden: string): Response | null {
    // A fan-out is recognised by its SIBLINGS: running rows on topics other
    // than the one the task is bound to. A single launch records its own row
    // as history, and counting that row gated every first turn with a 409.
    let running: TaskAttempt[] = [];
    try { running = attempts.list(taskId).filter((a) => a.state === "running"); } catch { return null; }
    const bound = svc.get(taskId)?.task.assignedTopicId ?? null;
    if (!running.some((a) => !bound || a.topicId !== bound)) return null;
    return json({
      error:
        `this task is in fan-out: ${running.length} parallel attempts are working the same task. ${forbidden}. ` +
        "work in YOUR worktree, commit everything on your branch, and end your turn with 2-3 sentences " +
        "describing what you did: the board composes the comparison from those.",
      code: "fanout_running",
    }, 409);
  }

  /**
   * The global coordinator uses the same agent transition path as a normal
   * Topic session. It only differs in how the board and actor were resolved
   * (both server-side above), so review/done gates, delivery capture, checks,
   * and broadcasts cannot silently diverge from the ordinary task surface.
   */
  async function patchGlobalOrchestratorTask(
    taskId: string,
    projectId: string,
    session: { actor: string; sessionKey: string; topicId: string },
    body: Record<string, unknown> | null,
    pathname: string,
    origin: "mcp" | "api",
  ): Promise<Response> {
    const archived = refuseArchived(svc.get(taskId, { projectId }), json);
    if (archived) return archived;
    const noDelivery = rejectDeliveryPatch(body);
    if (noDelivery) return noDelivery;
    const unexpected = rejectUnexpectedGlobalFields(
      body,
      ["status", "priority", "assignee", "text", "description", "summary", "legMs", "stage", "human_ask", "humanAsk", "human_ask_class", "humanAskClass", "human_ask_options", "humanAskOptions", "human_ask_short", "humanAskShort", "human_ask_yes", "humanAskYes", "human_ask_kind", "humanAskKind", "human_ask_topic", "humanAskTopic", "bar", "source", "createdSource", "created_source"],
    );
    if (unexpected) return unexpected;
    // `legMs` is transport for the review-check polling loop, not a persisted
    // task field. Strip it before the normal agent patch parser sees the body.
    const legMs = clampLegMs(body?.legMs);
    if (body && typeof body === "object") delete body.legMs;

    const gatedDelivery = await reviewDeliveryGate(taskId, projectId, body, legMs, pathname, {
      sessionKey: session.sessionKey,
      topicId: session.topicId,
    });
    if (gatedDelivery) return gatedDelivery;

    const parsed = parseTaskPatch(body, "agent", acceptPreview, resolveReservedAskClasses());
    if (!parsed.ok) return json(unapplicableFieldsBody(parsed.errors), 400);
    try {
      // Re-read immediately before mutation. The project id used here came from
      // the task row, never from the caller, and this guard also handles a
      // concurrent removal/move as a normal not-found result.
      const prev = svc.get(taskId, { projectId })?.task;
      const prevStatus = prev?.status;
      let task = svc.update({
        taskId,
        actor: "agent",
        by: session.actor,
        origin,
        projectId,
        // Deliberately no `agentTopicId`: that ordinary dispatched-agent
        // ownership carve-out would make a registry-authorized cross-board
        // coordinator depend on whichever task happens to own its Topic.
        patch: parsed.patch,
        // What it has instead is the coordinator's own carve-out: writing the
        // question for the person on a card whose opener has no chat to do it.
        asCoordinator: true,
      });
      if (prevStatus !== "done" && task.status === "done") requestCardProcessStop(opts, taskId);
      // The status is already written: a slow capture must not hold the answer, so it finishes on its own.
      // The status is already written: a slow capture must not hold the answer, so it finishes on its own.
      task = await captureWithin(captureDelivery(task, prevStatus), task, opts?.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS,
        (t) => announceDelivery(broadcastToAll, afterDelivery, projectId, prevStatus, t));
      // A registry-backed update changes a normal board card, not a parallel
      // status model. Preserve the board's queue accounting exactly: entering
      // Todo may be picked up by that board's configured dispatcher, while
      // leaving it cancels a queued grace timer. This is lifecycle accounting,
      // not a direct spawn/send/stop capability for the coordinator.
      if (dispatcher && prevStatus !== task.status) {
        if (task.status === "todo") dispatcher.onEnterTodo(projectId, taskId);
        else if (prevStatus === "todo") dispatcher.onLeaveTodo(taskId);
        if (task.status === "done") dispatcher.onBlockerDone(taskId);
        if (task.status === "review") dispatcher.onEnterReview?.(taskId);
      }
      emitReviewReadyEdge(broadcastToAll, projectId, task, prevStatus, undefined,
        () => svc.get(task.id)?.comments);
      triggerUrlProbe(taskId, task.outputUrl ?? null, projectId);
      return json(task);
    } catch (e) { return fail(e); }
  }

  return { filterMedia, acceptPreview, rejectDeliveryPatch, resolveSession, resolveGlobalOrchestratorSession, provenSession, sessionTokenRefusal, provenGlobalOrchestrator, resolveGlobalTask, resolveExplicitGlobalBoard, rejectUnexpectedGlobalFields, asTaskStatus, fail, checksRedGate, fanOutGate, reviewDeliveryGate, patchGlobalOrchestratorTask };
}
