import type { AppContext, RouteHandler } from "../types";
import { formRefusal } from "../../shared/ask-forms";
import { parsePersonAskClass, USER_ASK_REFUSAL } from "../../shared/ask-class";
import { waitForAnswer, beginAsk, endAsk, deliverAnswer, forgetBufferedAnswer, AskWaitError, ASK_LEG_MS } from "../lib/ask-user-bridge";
import { answerRecordedOnRow, questionTexts } from "../lib/question-outlives-asker";
import { createTaskService } from "../services/tasks";
import { routeAskToTaskThread, clearRoutedAsk, closeRoutedAsk, ENDED_LINE } from "../services/board-ask-routing";
import { spawnedChildOf } from "../lib/subagent-tool-policy";
import { outboundHoldOfSession } from "../lib/outbound-gate";
import {
  beginPermission,
  waitForDecision,
  deliverDecision,
  resolvePendingPermission,
  aliasPermission,
  cancelPermission,
  allowPendingPermissions,
  takeBufferedDecision,
  PermissionWaitError,
  permissionAgeMs,
} from "../lib/permission-bridge";
import { decideGrantForToolInProject, addProjectToolGrant, addToolGrant, listToolGrants, removeToolGrant } from "../lib/tool-grants";
import { permissionRulesForPath, projectForPath } from "../lib/permission-policy";
import { RUN_COMMAND_TOOL, SHELL_TOOLS, fixedRefusal, reviewPermission, type ReviewResult } from "../lib/permission-reviewer";
import { fixedRefusalNotice, rememberReviewedCommand, sessionPolicy } from "../lib/session-policy";
import { confineCommandCwd } from "../lib/command-process";
import { PRODUCTION_CHECKOUT_ROOT } from "../lib/live-checkout-branch-guard";
import { readDispatchBinding } from "../services/agent-job-quota";
import { decidePermissionPaint, toolNameOnRow as toolNameOnPaintRow } from "../lib/permission-paint";
import { cliDecisionFor, decisionFreesSession, isPermissionDecision } from "../../shared/permission-decision";
import { switchSessionToFree } from "../lib/session-free-mode";
import { etichettaAutore } from "../lib/message-author";
import { logActivity } from "../db/activity-log";
import { decodeCol } from "../../shared/message-blob";
import { recentActiveRows, rowCarryingTool, type AskHaystackRow } from "../lib/ask-answer-routing";
import { flushTurnBody } from "../lib/turn-body-flush";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";

/**
 * How long a permission request may wait for a row to announce its tool before
 * it is refused. Covers the two ways a LIVE turn's tool reaches the row late:
 * the request and the stream travel on different channels, and the body write
 * may be owed by the throttle (flushed first). See the refusal below.
 */
export const UNANNOUNCED_PERMISSION_GRACE_MS = 15_000;
import { isGlobalOrchestratorSession } from "../services/global-orchestrator-session";
import type { PermissionDecision, ToolPermissionOutcome, ToolPermissionRequest } from "../../shared/types";

/**
 * IL CANALE UMANO: le quattro rotte con cui una CLI si ferma e aspetta una
 * persona, più le regole che le permettono di non fermarsi affatto.
 *
 *   POST /api/sessions/:sessionKey/ask-user             una gamba della domanda
 *   POST /api/sessions/:sessionKey/permission           una gamba del permesso
 *   POST /api/sessions/:sessionKey/permission-response  il click che decide
 *   GET/POST /api/tool-grants, DELETE /api/tool-grants/:pattern   «consenti sempre»
 *
 * Scorporate da server/routes/topics.ts, dove stavano in mezzo a una quarantina
 * di altri blocchi di rotta. Stanno insieme perché sono UN meccanismo: il
 * rendez-vous a gambe corte (chi chiede torna ogni pochi secondi invece di
 * tenere un socket muto aperto per minuti) e le tre uscite che ne derivano —
 * deciso / in attesa / annullato. Le regole di `/api/tool-grants` sono il ramo
 * che salta il rendez-vous: `allow_always` le scrive, la gamba del permesso le
 * legge per prima cosa.
 *
 * A differenza di autoname/history/edit questo router non ha bisogno di NIENTE
 * dalla closure di createTopicsRouter: solo `ctx` e i moduli qui sopra. Resta
 * comunque montato da lì, alla stessa posizione che il blocco aveva nel
 * dispatch — l'ordine fra rotte è comportamento, non stile.
 */
/**
 * What a permission asks, in the words a list can show: the command of a
 * shell call («npm publish»), else the tool's name without the MCP prefix.
 * The bell's row reads it («Permesso: npm publish»).
 */
export function permissionLabel(toolName: string, input: unknown): string {
  const command = input && typeof input === "object" ? (input as { command?: unknown }).command : undefined;
  if (SHELL_TOOLS.has(toolName) && typeof command === "string" && command.trim()) {
    return command.trim().split("\n")[0]!.slice(0, 120);
  }
  return toolName.replace(/^mcp__/, "").replace(/__/g, " ");
}

/** The reviewer's verdict per open request: legs come back every few seconds and must not call the model again. */
const reviewedRequests = new Map<string, ReviewResult>();
const MAX_REVIEWED_REQUESTS = 500;

export interface PermissionRouterOptions {
  /** Injected by the test: the reviewer's model call. */
  reviewAsk?: (prompt: string) => Promise<string>;
  /** Injected by the test: the checkout the server runs from, whose branch no agent moves. */
  productionRoot?: string;
  /**
   * The board writer. Defaults to the real task service; injected by the test,
   * which has no board to write on and everything to check about WHEN a
   * question reaches the card thread and when it silently stops reaching it.
   */
  comment?: (args: { taskId: string; projectId: string; content: string; options: string[]; sessionKey?: string }) => string | null;
}

export function createPermissionRouter(ctx: AppContext, options: PermissionRouterOptions = {}): RouteHandler {
  const { json, readJSON, matchRoute, broadcastToAll, getTopicBySessionKey, saveSingleTopic, updateToolCallFields } = ctx;

  // The registry role remains recognizable even after a backing Topic has been
  // corrupted.  It never gets to use the generic human-approval bridge: the
  // coordinator's Codex-only profile has just the focused board tools, and a
  // raw row must not become an ordinary session merely because that invariant
  // no longer holds.
  const denyGlobalCoordinatorHumanBridge = (sessionKey: string): Response | null => {
    if (!isGlobalOrchestratorSession(ctx.db, sessionKey)) return null;
    return json({
      error: "the global coordinator does not use generic ask or permission bridges",
      code: "orchestrator_topic_invariant",
    }, 403);
  };

  // Le dipendenze dell'instradamento di una domanda nel thread di un task. Il
  // servizio dei task si costruisce qui e non si riceve, come fa la rotta dei
  // task: è una vista sul db, non uno stato, e due viste sullo stesso db sono
  // la stessa vista.
  const askRouting = {
    db: ctx.db,
    comment: options.comment ?? ((a: { taskId: string; projectId: string; content: string; options: string[]; sessionKey?: string; media?: string[] }) => {
      try {
        const svc = createTaskService(ctx.db);
        const written = svc.addComment({
          taskId: a.taskId,
          author: "agent",
          content: a.content,
          projectId: a.projectId,
          questionOptions: a.options,
          // Only paths the media route serves: the allowlist of
          // `comment_task media`.
          media: a.media?.filter((m) => { try { return ctx.isPathAllowed(m); } catch { return false; } }),
          // The question is asked DURING a turn: anchor it to the row it was
          // asked in, so the thread can draw it under that step instead of
          // beside the tool call that produced it.
          messageId: a.sessionKey ? ctx.isStreaming?.(a.sessionKey)?.messageId ?? null : null,
        });
        const task = svc.get(a.taskId, { projectId: a.projectId })?.task;
        if (task) broadcastToAll({ type: "task:updated", projectId: a.projectId, task });
        // THE ROW ID, not a boolean: it is what the card sends back when
        // somebody clicks the quick reply, and it is how the registry knows
        // which question that yes belonged to.
        return written?.id ?? null;
      } catch {
        // Il thread non ha accolto la domanda: il pannello nel tab resta, ed è
        // il ripiego giusto. Meglio una domanda raggiungibile in un posto solo
        // che una domanda che non esiste da nessuna parte.
        return null;
      }
    }),
    deliver: (sessionKey: string, answers: Record<string, string>) => deliverAnswer(sessionKey, answers),
  };

  return async function permissionRouter(req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    // POST /api/sessions/:sessionKey/ask-user
    //
    // One POLL LEG of the rendez-vous for the `mcp__topics__ask_user_question`
    // bridge tool. Called by the bridge subprocess when the model asks the human
    // a question; it blocks here for a few seconds and then answers one of three
    // ways: `{answers}` (the human submitted the panel, via
    // /api/chat/tool-response → deliverAnswer), `{pending:true}` (nobody has
    // answered yet — come straight back), or `{cancelled,reason}` (the ask is
    // over: aborted or superseded). Never "expired": no clock ends a question.
    //
    // WHY legs instead of one long block: the first live question died after
    // minutes with a socket connection error. A single request held open with
    // zero bytes flowing is exactly what an idle-socket timeout kills, and it
    // dies CLIENT-side, so no amount of server patience helps. Short legs always
    // come back; `beginAsk` keeps the age on the ask itself, not on the leg.
    //
    // The panel is NOT rendered from here — the CLI also emits a `tool_use` for
    // this call that the provider's detector turns into
    // `stream:tool_user_input_required`, so the UI is already showing the form
    // by the time we start waiting. We only supply the answer channel.
    {
      const bySession = matchRoute(pathname, "/api/sessions/:sessionKey/ask-user");
      if (bySession && method === "POST") {
        const sk = decodeURIComponent(bySession.sessionKey);
        const denied = denyGlobalCoordinatorHumanBridge(sk);
        if (denied) return denied;
        // SUBAGENT-23, extended to the CLI runtime: a spawn_agent child's
        // question would sit on screen in a chat nobody watches (its own topic,
        // not the one the person who spawned it is looking at). A native child
        // never reaches here (its tool list has no `ask_user_question` to call);
        // a CLI child's does, so this is the one place both runtimes share.
        if (spawnedChildOf(ctx.db, sk)) {
          return json({
            cancelled: true,
            reason: "ask_user_question: a sub-agent cannot put a question on screen. Put the choices in your result, whoever spawned you will carry them to the person",
          });
        }
        // The same for a turn a machine wake opened (a sub-agent's result, a
        // command's end, a card's outcome): nobody is in front of it, so the
        // question would stay on screen for hours and the open turn would
        // answer 409 `stream_in_flight` to everyone else meanwhile.
        if (ctx.isStreaming?.(sk)?.unattended) {
          return json({
            cancelled: true,
            reason: "ask_user_question: nobody opened this turn (an automatic wake). Put the question and its options in your reply and end the turn; the answer will come as a new message",
          });
        }
        const body = (await readJSON(req)) as { questions?: unknown; legMs?: unknown } | null;
        if (!Array.isArray(body?.questions) || body.questions.length === 0) {
          return json({ error: "questions (non-empty array) is required" }, 400);
        }
        // `cancelled`, not a 4xx: the bridge retries a failed leg as a dropped socket.
        if (!body.questions.every((q) => parsePersonAskClass((q as { class?: unknown } | null)?.class))) {
          return json({ cancelled: true, reason: USER_ASK_REFUSAL });
        }
        for (const q of body.questions as { question?: unknown }[]) {
          const unreadable = typeof q?.question === "string" ? formRefusal(q.question) : null;
          if (unreadable) return json({ cancelled: true, reason: `ask_user_question: question ${unreadable}` });
        }
        // The CALLER picks the leg length: it's the one whose socket dies, so it
        // knows its own idle budget. Clamped so a bad value can't turn this back
        // into the long-poll that broke, nor into a busy loop.
        const legMs = typeof body.legMs === "number" && Number.isFinite(body.legMs)
          ? Math.min(Math.max(body.legMs, 100), 60_000)
          : undefined;
        // No expiry branch here any more: this route answered "the question
        // expired with no answer" after 24 hours, which ended a question nobody
        // had cancelled. A question waits for its human (29/09).
        // The text of the question travels with the wait, so that after a
        // server restart the attention store can compare it with the saved
        // one (ATTN-07).
        const firstQuestion = (body.questions[0] as { question?: unknown } | undefined)?.question;
        beginAsk(sk, Date.now(), typeof firstQuestion === "string" ? firstQuestion.trim().slice(0, 200) : null);
        // THE ANSWER MAY ALREADY BE ON THE ROW. Given before a restart, it sat
        // in a buffer the restart emptied, while this child kept polling. The
        // row is the durable record, so the leg collects it there instead of
        // waiting forever for an answer the person already gave.
        {
          let rows: AskHaystackRow[] = [];
          try { rows = recentActiveRows(ctx, sk); } catch { /* no rows readable: wait as usual */ }
          const recorded = answerRecordedOnRow(rows, body.questions as unknown[], decodeCol);
          if (recorded) {
            // The same answer may also sit in the buffer (given between two
            // legs, no restart): this leg is its delivery, so the buffer must
            // not hand it on again once its TTL runs out.
            forgetBufferedAnswer(sk, { questions: questionTexts({ args: { questions: body.questions } }) });
            endAsk(sk);
            return json({ answers: recorded });
          }
        }
        // LA DOMANDA ESCE NEL THREAD DEL TASK, se questa sessione ne ha uno.
        // La chiamata è su OGNI gamba ma scrive una volta sola: il registro di
        // `routeAskToTaskThread` riconosce la domanda già aperta per questa
        // sessione e non la ripete. Le gambe sono lo stesso pannello, non
        // domande nuove, e un commento per gamba riempirebbe il thread di copie
        // ogni pochi secondi.
        //
        // Non sostituisce il pannello nel tab: lo affianca. Chi guarda la board
        // vede la domanda dove già risponde ai commenti, chi ha il tab aperto
        // continua a rispondere da lì, e la prima risposta che arriva chiude il
        // rendez-vous per entrambe le strade.
        //
        // IF THE CARD IS TAKEN by a question somebody is still waiting on -
        // another session of this task, or another request of this one -
        // `routeAskToTaskThread` returns `busy` and writes nothing. This ask
        // WAITS ITS TURN: the leg comes back in 25 seconds with the same
        // question, so the queue has a visible head and as soon as somebody
        // answers the first one the second comes out by itself. The turn was
        // parked on a person either way, and the panel in the tab stays its
        // other road.
        //
        // WAITING IS NOT `waitForAnswer` WHEN THE HOLDER IS THIS SAME SESSION,
        // and that is the whole of the second half of this fix. The rendez-vous
        // is keyed by SESSION and a second `waitForAnswer` on it SUPERSEDES the
        // first: a send confirmation of this session, already on the card and
        // polling, was killed by an unrelated `ask_user_question` opened from
        // the same turn (measured with both real routes - the send came back
        // "superseded by a newer question", took its own registry entry with it,
        // and left the confirmation on screen with buttons that reached
        // nothing). So the leg is spent WITHOUT registering a waiter and answers
        // `pending`: nothing of the question on the card is touched. A holder on
        // another session is a different rendez-vous and nothing to fear.
        //
        // The id of the thread row this ask owns, kept so the clears below name
        // THIS question instead of "everything this session has open": two
        // requests of one session share the rendez-vous, and a clear by session
        // deletes the entry of the one still waiting (measured on the send
        // gate, same registry). Only an id THIS ask wrote goes in it: an entry
        // the routing merely handed back belongs to whoever created it.
        let askId: string | undefined;
        // A CONFIRMATION OF THIS SESSION IS WAITING - AND THAT IS THE SAME FACT
        // WITH OR WITHOUT A CARD.
        //
        // `routed.busy` can only report it when the session belongs to a task:
        // a chat has no thread, `routeAskToTaskThread` returns null, and this
        // leg went straight on to `waitForAnswer` and superseded the send.
        // Measured with both real routes and no card: the generic question was
        // delivered the yes the person gave on the SEND panel, and the send came
        // back "superseded by a newer question". The gate's own lock is the fact
        // being asked about, and for a session with no card its key is exactly
        // `session:<k>` - so the answer comes from there, not from the card.
        //
        // Held means this leg touches NOTHING: no comment, no registry entry, no
        // waiter. It spends its time and comes back, and the confirmation on
        // screen is still the one the person is reading.
        let heldByThisSession = outboundHoldOfSession(sk);
        if (!heldByThisSession) {
          try {
            const routed = routeAskToTaskThread(askRouting, { sessionKey: sk, questions: body.questions as never[] });
            if (routed && routed.created === true && routed.askId) askId = routed.askId;
            if (routed && routed.busy !== undefined && routed.busy.sessionKey === sk) heldByThisSession = true;
          } catch { /* il pannello nel tab resta comunque */ }
        }
        if (heldByThisSession) {
          await new Promise((r) => setTimeout(r, legMs ?? ASK_LEG_MS));
          return json({ pending: true });
        }
        try {
          // The leg says WHAT it asked: it cannot name its row, and the texts
          // are what binds an answer to it (a buffered answer to another
          // question is not its result; see `bufferedAnswerFits`).
          const answers = await waitForAnswer(sk, {
            ...(legMs !== undefined ? { timeoutMs: legMs } : {}),
            questions: questionTexts({ args: { questions: body.questions } }),
          });
          // THIS QUESTION IS OVER, and this is where the registry is cleared.
          //
          // The `routeAskToTaskThread` registry is keyed by TASK and does not
          // look at the text: the entry exists only so the same comment is not
          // rewritten on every leg. Leaving it behind after an answer that came
          // from the tab PANEL means the NEXT question silently stops reaching
          // the card - the board shows "waiting on you" and what it wants
          // appears nowhere, which is the exact defect that module exists to
          // close. The other clear does not cover this case: it is an answer
          // written IN the thread (`answerRoutedAsk`, which deletes its own
          // entry).
          if (askId) clearRoutedAsk(askId);
          // The leg opened the ask above (`beginAsk`, every leg) and the answer
          // came out of the buffer: it was given between two legs, after
          // `deliverAnswer` had already closed the ask, so this leg re-opened a
          // question that is over. Nothing else would close it.
          endAsk(sk);
          return json({ answers });
        } catch (err: any) {
          // A leg expiring is the NORMAL case — the human is still reading.
          // Only a genuinely finished ask (cancelled/superseded) ends the tool.
          if (err instanceof AskWaitError && err.code === "timeout") {
            return json({ pending: true });
          }
          // Cancelled or superseded: the question is gone, so is the entry. If
          // another question took the card meanwhile, this names ours and
          // leaves that one alone. The block in the thread is closed with a line
          // of its own, because a quick-reply nobody can answer any more is a
          // person clicking into silence.
          if (askId) closeRoutedAsk(askRouting, askId, ENDED_LINE);
          // Uses `reason`, not `error`, so the bridge's httpJson passes it
          // through instead of auto-throwing on `error`.
          return json({ cancelled: true, reason: err?.message ?? String(err) });
        }
      }
    }

    // POST /api/sessions/:sessionKey/permission
    //
    // Una GAMBA del rendez-vous del CANALE DI PERMESSO. La chiama il bridge
    // (`mcp__topics__approval_prompt`) quando la CLI, invece di eseguire uno
    // strumento, chiede il permesso — cioè in ogni `--permission-mode` che non
    // sia `bypassPermissions`. Senza questa rotta quella richiesta diventava un
    // no muto («…but you haven't granted it yet»), e con lei sparivano TUTTI i
    // tool MCP e ogni scrittura fuori dalla cwd.
    //
    // Tre risposte, esattamente come la gamba di una domanda:
    //   { decision }            qualcuno ha deciso (o una regola lo copriva)
    //   { pending: true }       nessuno ha ancora premuto — torna subito
    //   { cancelled, reason }   la richiesta è finita: turno interrotto o scaduta
    //
    // Il pannello lo dipinge QUESTA rotta, non lo stream: la chiamata al tool di
    // prompt non compare nella trascrizione (verificato sul filo), quindi non
    // c'è nessun `tool_use` da cui il rilevatore possa ricavarla. Si aggancia
    // alla riga che è GIÀ a schermo — quella dello strumento in attesa — perché
    // il `tool_use_id` che la CLI passa è lo stesso id di quella riga.
    {
      const permM = matchRoute(pathname, "/api/sessions/:sessionKey/permission");
      if (permM && method === "POST") {
        const sk = decodeURIComponent(permM.sessionKey);
        const denied = denyGlobalCoordinatorHumanBridge(sk);
        if (denied) return denied;
        const body = (await readJSON(req)) as
          | { toolName?: unknown; input?: unknown; toolUseId?: unknown; legMs?: unknown }
          | null;
        const toolName = typeof body?.toolName === "string" ? body.toolName : "";
        const toolUseId = typeof body?.toolUseId === "string" && body.toolUseId ? body.toolUseId : "";
        if (!toolName || !toolUseId) {
          return json({ error: "toolName and toolUseId are required" }, 400);
        }
        // 0. The person already decided THIS request, between two legs? Then
        //    that word comes back, before any rule: «always allow» writes a
        //    rule and the next leg, checking rules first, would answer `allow`
        //    on its own and leave the human's `allow_always` in the pantry.
        //    It also keeps a decided request from being re-opened and its
        //    panel repainted for nobody.
        {
          const decided = takeBufferedDecision(sk, toolUseId);
          if (decided !== undefined) return json({ decision: decided });
        }

        // 1. Una regola lo copre già (e nessun divieto fisso lo ferma)? Allora non si disturba nessuno. Qui dentro
        //    c'è anche `mcp__topics__*`: sono le mani di Topics, e il 7 agosto
        //    una richiesta di permesso è arrivata proprio su
        //    `ask_user_question` — serviva il permesso di mostrare un pannello
        //    per poter mostrare un pannello.
        // 1-bis. Questa CHAT è passata a libera? Allora non c'è niente da
        //    chiedere: si consente e basta, senza aprire un pannello.
        //
        //    È la seconda metà di «Passa a libero» (vedi lib/session-free-mode.ts).
        //    La prima — il livello scritto sul topic — vale dal prossimo spawn,
        //    perché `--permission-mode` si decide alla nascita del figlio CLI: il
        //    processo che sta girando ADESSO è nato in una modalità che chiede e
        //    continuerà a chiedere fino a che non muore. Senza questa riga
        //    «passa a libero» avrebbe liberato la sessione DOPO il turno in cui
        //    è stato premuto, cioè non avrebbe fatto quello che dice.
        //
        //    Vale per QUESTA sessione, letta dal suo topic: nessuna regola
        //    globale, nessuna altra chat toccata.
        //    «Approva per me» wins over a leftover `yolo` level: the spawn mode
        //    follows the policy, so the reviewer must see the request too.
        const { row: topicRow, topic: liveTopic, reviewing, asks, free: sessionFree } = sessionPolicy(ctx, sk);
        // Fixed refusals come before any consent, saved or free: none of them can overrule one.
        // Where the CLI actually runs: a card's worktree sits outside the project folder.
        const agentCwd = ctx.resolveTopicCwd(liveTopic) ?? topicRow?.project_path;
        // `run_command` names its own folder, and starts there: the rules read that one.
        const runs = toolName === RUN_COMMAND_TOOL && agentCwd ? body?.input as { command?: unknown; cwd?: unknown } | null | undefined : undefined;
        const agentFolder = runs && agentCwd ? confineCommandCwd(agentCwd, undefined) : null;
        const runCwd = runs && agentCwd ? confineCommandCwd(agentCwd, runs.cwd) : null;
        const judged = {
          toolName,
          input: body?.input,
          scope: { productionRoot: options.productionRoot ?? PRODUCTION_CHECKOUT_ROOT },
          cwd: runCwd ?? agentCwd,
          ...(runs ? { newShellIn: runCwd !== null && runCwd === agentFolder ? "agent-folder" as const : "elsewhere" as const } : {}),
        };
        const refusal = fixedRefusal(judged, { free: !reviewing && sessionFree, reviewed: reviewing });
        if (refusal) return json({ cancelled: true, reason: fixedRefusalNotice(toolName, refusal) });

        // A saved consent names a tool, never a command: on a shell and on Read it would switch the reviewer off.
        const projectId = projectForPath(ctx.db as never, topicRow?.project_path)?.id ?? null;
        const tooBroad = reviewing && (SHELL_TOOLS.has(toolName) || toolName === "Read");
        // Under «always ask» a shell of Topics is no «hand of Topics»: the built-in consent does not answer for it.
        const builtIn = !(asks && SHELL_TOOLS.has(toolName));
        if (!tooBroad && decideGrantForToolInProject(toolName, projectId, { builtIn }) === "allow") {
          return json({ decision: "allow" });
        }
        if (!reviewing && sessionFree) {
          return json({ decision: "allow" });
        }

        // 1-quater. «Approva per me»: the reviewer answers in the person's place.
        //    allow and deny are final (a deny goes back to the agent with its
        //    reason); a flag falls through to the person, or, when nobody can
        //    be asked (a board card, an automatic wake), becomes a deny with the
        //    reason the agent reads. Fixed refusals live inside the reviewer.
        let reviewerNote: string | undefined;
        if (topicRow && reviewing) {
          const reviewKey = `${sk}\u0000${toolUseId}`;
          let reviewed = reviewedRequests.get(reviewKey);
          const onCard = readDispatchBinding(ctx.db as never, sk).dispatched;
          if (!reviewed) {
            reviewed = await reviewPermission({
              ...judged,
              onCard,
              projectRules: permissionRulesForPath(ctx.db as never, topicRow.project_path),
            }, options.reviewAsk ? { ask: options.reviewAsk } : {});
            if (reviewedRequests.size >= MAX_REVIEWED_REQUESTS) reviewedRequests.delete(reviewedRequests.keys().next().value as string);
            reviewedRequests.set(reviewKey, reviewed);
            // The start of the command asks no model again: it only needs to know that one judged it.
            if (runCwd && reviewed.verdict !== "deny") rememberReviewedCommand(sk, String(runs?.command ?? ""), runCwd);
          }
          if (reviewed.verdict === "allow") return json({ decision: "allow" });
          if (reviewed.verdict === "deny") {
            return json({ cancelled: true, reason: `permission for ${toolName} refused by the reviewer: ${reviewed.reason}` });
          }
          // An automatic wake falls through to the unattended refusal below.
          const automaticWake = ctx.isStreaming?.(sk)?.unattended === true;
          if (!automaticWake && onCard) {
            return json({
              cancelled: true,
              reason: `permission for ${toolName} was flagged by the reviewer and nobody can approve it here: ${reviewed.reason}. Do it another way, or say in your reply what you need and why`,
            });
          }
          reviewerNote = reviewed.reason;
        }

        // 1-ter. A turn a machine wake opened (or a nudge after one) has nobody
        //    in front of it (SUBAGENT-33): a panel would sit there for the whole
        //    TTL, two hours, with the turn open and every other agent's message
        //    answered 409 `stream_in_flight`. The CLI reads `cancelled` as a
        //    deny and the model reads the reason. Rules and free mode above
        //    still allow: they need nobody.
        if (ctx.isStreaming?.(sk)?.unattended) {
          return json({
            cancelled: true,
            reason: `permission for ${toolName}: nobody opened this turn (an automatic wake), so nobody can approve it. Say in your reply what you need and why, and end the turn; the go-ahead will come as a new message`,
          });
        }

        const legMs = typeof body?.legMs === "number" && Number.isFinite(body.legMs)
          ? Math.min(Math.max(body.legMs, 100), 60_000)
          : undefined;

        if (!beginPermission(sk, toolUseId, undefined, undefined, permissionLabel(toolName, body?.input))) {
          cancelPermission(sk, toolUseId, "no answer: the request expired");
          return json({ cancelled: true, reason: "permission: the request expired with no answer" });
        }
        // Set below when no row carries the tool yet: the leg then comes back
        // at the end of the grace instead of after a whole poll interval.
        let legCapMs: number | undefined;

        // 2. Il pannello si dipinge finché non è a schermo — non «una volta».
        //
        // Dipingerlo solo alla PRIMA gamba lo rende irrecuperabile: se quella
        // scrittura si perde (i blocchi hanno un altro proprietario dentro lo
        // stream, e `persistBlocks` può passarci sopra), oppure se il server si
        // riavvia mentre la richiesta è aperta, la riga resta a girare per
        // sempre sotto un piede che dice «in attesa della tua risposta». È
        // successo al primo permesso vero, il 7 agosto.
        //
        // Quindi: si guarda la riga com'è ADESSO, e si ridipinge se non mostra
        // già questo pannello. Una lettura ogni 25 secondi per richiesta
        // aperta, e nessuno stato che possa restare perso.
        {
          const request: ToolPermissionRequest = {
            toolName,
            input: (body?.input ?? {}) as Record<string, unknown>,
            requestedAt: Date.now(),
            ...(reviewerNote ? { reviewerNote } : {}),
          };
          // Quale riga, e ci sta già: è politica, e ora vive in
          // `lib/permission-paint.ts` con i suoi test (ripiego per nome, i
          // blocchi che battono `tool_calls`, «nel dubbio si ridipinge»). Qui
          // restano la lettura e gli effetti.
          //
          // THE ROW THAT ANNOUNCED THIS TOOL, not the last one (card C8,
          // de3b5a0b). A late answer of a turn the watchdog closed writes its
          // tools on that turn's row, above the sweep's notice: painting the
          // last row wrote nothing, and the CLI held the session for the whole
          // TTL behind a panel nobody could see. A live turn may still owe its
          // row the tool (the body throttle), so that write is flushed first.
          flushTurnBody(sk);
          let row: { tool_calls?: string | null; blocks?: string | null } | undefined;
          let carryingRowId: string | null = null;
          let lastRowId: string | null = null;
          try {
            const recent = recentActiveRows(ctx, sk);
            carryingRowId = rowCarryingTool(recent, toolUseId, decodeCol);
            lastRowId = recent[0]?.id ?? null;
            // The carrying row when there is one; else the last row, where the
            // name fallback of `decidePermissionPaint` has always looked.
            const target = recent.find((r) => r.id === carryingRowId) ?? recent[0];
            if (target) row = { tool_calls: decodeCol(target.tool_calls), blocks: decodeCol(target.blocks) };
          } catch { /* riga illeggibile: si ridipinge */ }
          const { targetId, aliasTo, alreadyPainted } = decidePermissionPaint(row, toolUseId, toolName);
          // Il click arriverà con l'id della RIGA: la corrispondenza si SCRIVE
          // adesso, invece di indovinarla al ritorno.
          if (aliasTo) aliasPermission(sk, toolUseId, aliasTo);
          const paintRowId = carryingRowId ?? (aliasTo ? lastRowId : null);

          // NOBODY ANNOUNCED THIS TOOL: say no instead of holding the session.
          //
          // No row carries the id and the name fallback found nothing, so no
          // panel can be painted and nobody can answer: the old path opened a
          // wait for the whole TTL (two hours) with every watchdog disarmed and
          // the sidebar saying "waiting for you". A few seconds of grace first,
          // because this request travels on another channel than the stream
          // (the CLI's permission tool over HTTP, the tool_use on stdout) and a
          // live turn's tool may land a moment later; then the CLI gets a
          // clean refusal it can report.
          if (!paintRowId) {
            const openFor = permissionAgeMs(sk, toolUseId) ?? 0;
            if (openFor >= UNANNOUNCED_PERMISSION_GRACE_MS) {
              cancelPermission(sk, toolUseId, "no turn announced this tool");
              console.warn(`[permission] ${sk}: ${toolName} (${toolUseId}) is on no row after ${Math.round(openFor / 1000)}s, refused instead of waiting`);
              return json({ cancelled: true, reason: "permission: no open turn announced this tool, so nobody can answer it" });
            }
            legCapMs = Math.max(100, UNANNOUNCED_PERMISSION_GRACE_MS - openFor);
          }

          if (!alreadyPainted) {
            const topic = getTopicBySessionKey(sk);
            if (paintRowId) {
              updateToolCallFields(sk, targetId, {
                status: "awaiting_permission",
                permissionRequest: request,
                permissionOutcome: undefined,
              }, { rowId: paintRowId });
            }
            broadcastToAll({
              type: "stream:tool_permission_required",
              sessionKey: sk,
              topicId: topic?.id,
              toolCallId: targetId,
              request,
            });
          }
        }

        // 3. Aspetta che qualcuno prema.
        try {
          const legTimeout = legCapMs !== undefined ? Math.min(legMs ?? legCapMs, legCapMs) : legMs;
          const decision = await waitForDecision(sk, toolUseId, legTimeout !== undefined ? { timeoutMs: legTimeout } : {});
          return json({ decision });
        } catch (err: any) {
          if (err instanceof PermissionWaitError && err.code === "timeout") {
            return json({ pending: true });
          }
          return json({ cancelled: true, reason: err?.message ?? String(err) });
        }
      }
    }

    // POST /api/sessions/:sessionKey/permission-response
    //
    // La decisione umana su UN permesso. Endpoint suo, e non un ramo dentro
    // `/api/chat/tool-response`: lì la risposta è un `ToolUserResponse` — una
    // mappa domanda→testo, pensata per essere riletta da un MODELLO. Un
    // permesso ha tre esiti esatti, li rilegge il SERVER, e uno dei tre scrive
    // una regola permanente. Farli viaggiare sullo stesso tubo voleva dire
    // riconoscere la decisione per prefisso di stringa dentro una chiave in
    // prosa: reggeva finché nessuno toccava un'etichetta.
    {
      const respM = matchRoute(pathname, "/api/sessions/:sessionKey/permission-response");
      if (respM && method === "POST") {
        const sk = decodeURIComponent(respM.sessionKey);
        const denied = denyGlobalCoordinatorHumanBridge(sk);
        if (denied) return denied;
        const body = (await readJSON(req)) as { toolCallId?: unknown; decision?: unknown } | null;
        const toolCallId = typeof body?.toolCallId === "string" ? body.toolCallId : "";
        if (!toolCallId) return json({ error: "toolCallId is required" }, 400);
        // Sul confine si valida, non si spera: un valore che non riconosciamo
        // NON diventa un sì per inerzia, e nemmeno un no silenzioso — è un 400,
        // e chi ha premuto lo vede.
        if (!isPermissionDecision(body?.decision)) {
          return json({ error: "decision must be allow | allow_always | deny | allow_free", code: "invalid_decision" }, 400);
        }
        const decision: PermissionDecision = body.decision;

        // A standing grant or a switch to free mode widens what the agents may do: only the person
        // concedes it (card 3d385474). A plain allow/deny of this one request stays open. The check
        // comes first so a refusal leaves the request pending.
        if ((decision === "allow_always" || decision === "allow_always_project" || decisionFreesSession(decision)) && !(await isVerifiedPerson(req, ctx.db))) {
          return json({ ...personOnlyBody("a standing permission or free mode"), code: "person_only" }, 403);
        }

        const openId = resolvePendingPermission(sk, toolCallId);
        if (!openId) {
          // Il pannello è a schermo ma sotto non c'è più nessuno: turno morto,
          // server riavviato, richiesta scaduta. Dirlo è meglio che accettare
          // un click che non arriverà da nessuna parte.
          return json({ error: "no permission request is open for this row", code: "permission_not_pending" }, 409);
        }

        const decidedAt = new Date().toISOString();
        const topic = getTopicBySessionKey(sk);
        // Il nome dello strumento, letto dalla riga: è l'unica cosa che sappiamo
        // per certo di questa richiesta una volta che il click è arrivato.
        // Illeggibile è una risposta legittima — nessuna delle due decisioni che
        // lo usano dipende da lui per essere presa.
        //
        // BOTH columns are read, and `lib/permission-paint.ts` decides (blocks
        // first, column as fallback): a row with blocks has `tool_calls = '[]'`
        // on disk, and reading only that column was how "always allow" quietly
        // stopped writing the rule.
        // The row that carries a tool, among the recent ones: its name is read
        // there and the outcome is written there, by id. The last row is that
        // row only while nothing was written after it (card C8).
        const rowOfTool = (toolId: string): { id: string; tool_calls?: unknown; blocks?: unknown } | null => {
          try {
            const recent = recentActiveRows(ctx, sk);
            const id = rowCarryingTool(recent, toolId, decodeCol);
            return recent.find((r) => r.id === id) ?? null;
          } catch {
            return null;
          }
        };
        const toolNameOnRow = (): string | null => {
          const row = rowOfTool(toolCallId);
          if (!row) return null;
          return toolNameOnPaintRow({ tool_calls: decodeCol(row.tool_calls), blocks: decodeCol(row.blocks) }, toolCallId);
        };
        // Nothing carries it: there is no row to write the outcome on.
        const writeOutcome = (toolId: string, patch: { status: "running"; permissionOutcome: ToolPermissionOutcome }) => {
          const row = rowOfTool(toolId);
          if (row) updateToolCallFields(sk, toolId, patch, { rowId: row.id });
        };
        if (decision === "allow_always") {
          // Il pattern è il nome dello strumento: scriverne uno più largo (tutto
          // il server MCP) sarebbe concedere qualcosa che nessuno ha premuto.
          // Se la riga è illeggibile, la concessione di QUESTA volta vale comunque.
          const name = toolNameOnRow();
          if (name) addToolGrant(name, sk);
        }

        if (decision === "allow_always_project") {
          // Scoped to the project of this chat: the same pattern rule as the global grant.
          const name = toolNameOnRow();
          const projectPath = (() => {
            try { return (ctx.db.prepare("SELECT project_path FROM topics WHERE session_key = ? LIMIT 1").get(sk) as { project_path: string | null } | undefined)?.project_path; } catch { return null; }
          })();
          const pid = projectForPath(ctx.db as never, projectPath)?.id;
          if (name && pid) addProjectToolGrant(pid, name, sk);
        }

        const outcome: ToolPermissionOutcome = { decision, decidedAt };

        // «Passa a libero»: la stessa pressione consente QUESTA richiesta e
        // cambia il regime della chat. Prima il regime, poi la consegna: se il
        // passaggio non riesce (una sessione senza topic non ha un livello dove
        // scriverlo) chi ha premuto deve vedere un errore, non un permesso
        // concesso e una promessa di libertà che nessuno ha mantenuto.
        let freed = false;
        if (decisionFreesSession(decision)) {
          const change = switchSessionToFree({ getTopicBySessionKey, saveSingleTopic, broadcastToAll }, sk);
          if (!change) {
            return json(
              { error: "this session has no topic: there is nowhere to write the mode", code: "no_topic_for_session" },
              409,
            );
          }
          freed = true;
          // CHI l'ha fatto resta scritto sulla riga — la traccia nel thread —
          // e nel registro, che è dove si va a guardare quando la domanda è
          // «da quando questa chat non chiede più, e chi l'ha deciso».
          outcome.actor = etichettaAutore(ctx.db as never, ctx.requestIdentity?.(req) ?? null);
          logActivity({
            category: "permission",
            level: "warn",
            title: "session switched to free mode from the permission panel",
            detail: `tool allowed: ${toolNameOnRow() ?? "unknown"} · previous level: ${change.previous ?? "not chosen"}`,
            entityType: "topic",
            entityId: change.topic.id,
            actor: outcome.actor,
            sessionKey: sk,
          });
        }

        deliverDecision(sk, openId, cliDecisionFor(decision));
        // La riga torna a girare, e l'esito RESTA: chi rilegge la chat vede chi
        // ha detto cosa, non solo che a un certo punto il tool è partito.
        writeOutcome(toolCallId, { status: "running", permissionOutcome: outcome });
        broadcastToAll({
          type: "stream:tool_permission_resolved",
          sessionKey: sk,
          topicId: topic?.id,
          toolCallId,
          outcome,
        });

        // La sessione è libera: ogni ALTRO pannello aperto su questa chat non ha
        // più niente da chiedere. Chiuderli qui — invece di lasciarli morire di
        // TTL — è ciò che impedisce a un turno di restare «in attesa di una
        // persona» (e quindi fuori dalla vista di watchdog e reaper) mentre la
        // persona ha già risposto per tutti.
        if (freed) {
          for (const served of allowPendingPermissions(sk)) {
            const alsoOutcome: ToolPermissionOutcome = { decision: "allow", decidedAt, actor: outcome.actor };
            for (const rowId of [served.toolUseId, ...served.rowIds]) {
              writeOutcome(rowId, { status: "running", permissionOutcome: alsoOutcome });
              broadcastToAll({
                type: "stream:tool_permission_resolved",
                sessionKey: sk,
                topicId: topic?.id,
                toolCallId: rowId,
                outcome: alsoOutcome,
              });
            }
          }
        }
        return json({ ok: true, decidedAt, ...(freed ? { autonomyLevel: "yolo" } : {}) });
      }
    }

    // GET/POST/DELETE /api/tool-grants — le regole di «Consenti sempre».
    //
    // Un consenso permanente che non si può rileggere né togliere è una porta
    // che si apre e basta. Qui si leggono, si aggiungono a mano e si revocano.
    {
      if (pathname === "/api/tool-grants" && method === "GET") {
        return json({ grants: listToolGrants() });
      }
      if (pathname === "/api/tool-grants" && method === "POST") {
        // A standing exception is the person's to write (card 3d385474); revoking one stays open.
        if (!(await isVerifiedPerson(req, ctx.db))) return json({ ...personOnlyBody("adding a tool grant"), code: "person_only" }, 403);
        const body = (await readJSON(req)) as { pattern?: unknown } | null;
        const pattern = typeof body?.pattern === "string" ? body.pattern.trim() : "";
        if (!pattern) return json({ error: "pattern is required" }, 400);
        if (!addToolGrant(pattern)) {
          return json({ error: "invalid pattern (a bare '*' is not a rule)", code: "invalid_pattern" }, 400);
        }
        return json({ ok: true, grants: listToolGrants() });
      }
      const grantM = matchRoute(pathname, "/api/tool-grants/:pattern");
      if (grantM && method === "DELETE") {
        const removed = removeToolGrant(decodeURIComponent(grantM.pattern));
        return json({ ok: true, removed, grants: listToolGrants() });
      }
    }
    return null;
  };
}
