import { recentActiveRows, rowCarryingAsk, rowCarryingTool, type AskHaystackRow } from "../lib/ask-answer-routing";
import { patchLiveTool } from "../lib/turn-body-flush";
import type { AppContext, RouteHandler, Topic, ToolCall } from "../types";
import { type AIProvider } from "../providers";
import { isGlobalOrchestratorSession } from "../services/global-orchestrator-session";
import { askStillPolled, deliverAnswer, hasPendingAsk, openAskIdentity, ASK_NOT_CURRENT_LINE } from "../lib/ask-user-bridge";
import { storedToolCall, routeAnswer, liveQuestionCallId, questionTexts, answerAsNextMessage, type StoredQuestionCall } from "../lib/question-outlives-asker";
import { type AnswerRelay } from "../lib/answer-relay";
import { answerMailFromChat } from "../lib/outbound-mail-ledger";
import { markAnswerOwed } from "../lib/owed-answers";
import { isPlanApprovalAnswer } from "../lib/plan-approval";
import { CONFIRM_EXPIRED_ERROR, isGoogleCallTool } from "../../shared/outbound-confirm";
import { decodeCol } from "../../shared/message-blob";
import { getSavingHold } from "../services/saving-hold";
import { cleanEnableJobIds, jobsInAnswer, switchNote, type JobSwitchOutcome } from "../lib/chat-job-enable";
import { approvalComment, approvalsInAnswer, cleanApproveTaskIds, type CardApprovalOutcome } from "../lib/chat-card-approval";
import { isPersonByInterface, personOnlyBody, carriesPersonSignature, isPersonForOwnSetting, isVerifiedPerson } from "../lib/person-signature";
import { resolveRequestSigner } from "../lib/request-signer";
import { answersConfirm, isOutboundConfirmationTool, outboundHoldOfSession } from "../lib/outbound-gate";

/** POST /api/chat/tool-response: resume a paused AskUserQuestion / MCP elicitation. */
export function createToolResponseRoutes(
  ctx: AppContext,
  deps: {
    resolveProvider: (topic?: Topic | null) => AIProvider;
    answerRelay: AnswerRelay;
  },
): RouteHandler {
  const { resolveProvider, answerRelay } = deps;
  const { broadcastToAll, getTopicBySessionKey, updateToolCallFields, readJSON, json, errorResponse, db } = ctx;
  /** How far back an answer looks for its question when the short window misses it. */
  const QUESTION_LOOKBACK_ROWS = 400;

  return async function toolResponseRoutes(req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {
    // --- The cards an option approves, seen before the click (card be52a064) ---
    //
    // An `ask_user_question` option may carry `approve_task_ids`; its label alone ("Yes, go ahead")
    // does not say which cards picking it approves. The panel asks here, for the chat that asked,
    // and lists each card under the option with its title and link. The verdict is the same check
    // the answer runs before writing an ok, so a card the panel marks as not approvable is one the
    // click will not approve either.
    if (method === "GET" && pathname === "/api/chat/approvable-cards") {
      const sessionKey = url.searchParams.get("sessionKey") ?? "";
      const ids = cleanApproveTaskIds((url.searchParams.get("ids") ?? "").split(","));
      if (!sessionKey) return errorResponse(400, "sessionKey required");
      const check = ctx.approvableCards;
      return json({ cards: check ? check(sessionKey, ids) : ids.map((taskId) => ({ taskId, verdict: "not_found" })) });
    }

    // The jobs an option switches on, named under it before the click (SCHED-16). The time of the question
    // is read from its stored call, never from the client.
    if (method === "GET" && pathname === "/api/chat/askable-jobs") {
      const sessionKey = url.searchParams.get("sessionKey") ?? "";
      const toolCallId = url.searchParams.get("toolCallId") ?? "";
      const ids = cleanEnableJobIds((url.searchParams.get("ids") ?? "").split(","));
      if (!sessionKey || !toolCallId) return errorResponse(400, "sessionKey and toolCallId required");
      const asked = storedToolCall(recentActiveRows(ctx, sessionKey, QUESTION_LOOKBACK_ROWS), toolCallId, decodeCol);
      return json({ jobs: ctx.chatJobs?.look(ids, asked?.startedAt) ?? ids.map((jobId) => ({ jobId, verdict: "not_found" })) });
    }

    // --- Tool response (resume a paused AskUserQuestion / MCP elicitation) ---
    //
    // Companion endpoint to the `onUserInputRequired` callback wired into
    // the stream handler above. The provider has paused the turn waiting
    // for a `tool_result` block on its stdin; we validate the submission
    // against the still-pending request on its side, persist the user's
    // answer onto the assistant message's tool_calls blob (so the
    // exchange survives reload), and ask the provider to inject the
    // result. Status transitions waiting_for_input → running; the next
    // `tool_result` from the CLI will flip it to success/error normally.
    if (method === "POST" && pathname === "/api/chat/tool-response") {
      // A signature covers the body: it is checked before the body is read.
      if (carriesPersonSignature(req)) await isVerifiedPerson(req, db);
      const body = await readJSON(req);
      const sessionKey = body?.sessionKey;
      const toolCallId = body?.toolCallId;
      const response = body?.response;
      if (!sessionKey || !toolCallId || !response || typeof response.kind !== 'string') {
        return errorResponse(400, "sessionKey, toolCallId, and response{kind,...} required");
      }
      // The global coordinator deliberately exposes no approval/elicitation
      // tools. Do not let a direct request reach the generic provider-resume
      // path, especially if a raw registry row has been corrupted to another
      // provider.
      if (isGlobalOrchestratorSession(db, sessionKey)) {
        return json({
          error: "the global coordinator does not accept generic tool responses",
          code: "orchestrator_topic_invariant",
        }, 403);
      }

      // The saving-phase panel (proceed / leave-for-later buttons) has no turn and no asker: its
      // click is answered here, before the bridge and provider paths that would look for one.
      if (response.kind === 'questions') {
        const saving = getSavingHold();
        if (saving?.owns(sessionKey, toolCallId)) {
          const choice = saving.answer(sessionKey, toolCallId, (response.answers || {}) as Record<string, unknown>);
          if (!choice) return json({ error: 'The answer names neither button of this question.', code: 'saving_answer_unknown' }, 400);
          return json({ ok: true, submittedAt: new Date().toISOString(), deliveredAs: 'saving-hold', choice });
        }
      }

      // --- Bridge ask path: mcp__topics__ask_user_question ---
      // The Topics MCP bridge tool answers through the bridge subprocess'
      // OWN JSON-RPC response (see server/lib/ask-user-bridge.ts), NOT via a
      // stdin `tool_result` line. A blocked bridge handler for this session
      // means THIS session's pending input IS the bridge ask (the CLI blocks
      // the turn on one ask at a time), so route the answer to the rendez-vous
      // and skip the provider stdin path entirely. Without this, the answer
      // would be written to stdin AND returned by the bridge — a double result
      // that desyncs the transcript.
      // Il tool che si sta rispondendo È il pannello del bridge?
      //
      // `hasPendingAsk` legge una mappa IN MEMORIA, e quella mappa si svuota a
      // ogni riavvio del server mentre il figlio continua a pollare imperterrito
      // (le sue gambe ripartono da sole). In quella finestra la risposta
      // dell'umano cadeva nel ramo di sotto — stdin del provider — dove nessuno
      // la aspetta: il pannello restava su «Invio…» per sempre e la risposta si
      // perdeva. Osservato il 4 agosto su topic:ed2070df, con la POST arrivata
      // al server e il figlio che continuava a chiedere.
      //
      // Il nome del tool è un fatto della RIGA, non della memoria di questo
      // processo: se è il pannello, la risposta va al rendez-vous — che se non
      // c'è nessuno in ascolto la mette da parte per la gamba successiva
      // (`deliverAnswer` bufferizza apposta).
      // NOT ONLY THE LAST ROW - the rule and its measurement live in
      // `lib/ask-answer-routing.ts`. The window is short on purpose: the
      // question being answered belongs to this exchange, and a scan of the
      // whole session would cost a table walk per answer.
      //
      // A QUESTION IS NOT LOST TO THE WINDOW. It now outlives its turn, and the
      // machine turns after it (a relaunch, a goal nudge, a command's wake) can
      // push it past the last twenty rows: found nowhere, the answer went to
      // the provider's stdin path and died there (503/404) while the row stayed
      // `waiting_for_input`. Only when the short window misses it, the lookup
      // looks further back.
      const recentRows = (() => {
        try {
          const rows = recentActiveRows(ctx, sessionKey);
          if (response.kind !== 'questions' || rowCarryingTool(rows, toolCallId, decodeCol)) return rows;
          return recentActiveRows(ctx, sessionKey, QUESTION_LOOKBACK_ROWS);
        } catch { return [] as AskHaystackRow[]; }
      })();
      const askRowId = response.kind === 'questions' ? rowCarryingAsk(recentRows, toolCallId, decodeCol) : null;
      // EVERY WRITE OF THIS ROUTE GOES ON THE ROW THAT CARRIES THE TOOL, by id,
      // whatever the tool: a question, the outbound gate's confirmation painted
      // on its `send_mail` row, a plan, a provider's paused tool. The last row
      // is that row only while nothing was written after it: a sweep notice, a
      // resend, a woken turn (card 1046df0b). `null` means the tool was never
      // announced in the window, and then nothing is written: never "the last
      // row" instead.
      const toolRowId = rowCarryingTool(recentRows, toolCallId, decodeCol);
      // THE CONFIRMATION OF A MAIL OR A GOOGLE WRITE IS ONE CLICK FROM THE INTERFACE, no signature: the
      // person ruled these are ordinary things to let an AI do. A request carrying an agent credential is
      // still refused. Cancelling, and any other answer, stays open to everyone.
      const confirmsASend = response.kind === 'questions' && answersConfirm(response.answers)
        && ((!!toolRowId && isOutboundConfirmationTool(storedToolCall(recentRows, toolCallId, decodeCol)?.name)) || outboundHoldOfSession(sessionKey));
      if (confirmsASend && !isPersonByInterface(req, db)) {
        return json(personOnlyBody("confirming a mail or a Google write"), 403);
      }
      // And in the timeline of the turn that asked, if it still writes: its
      // next write rewrites the row from there (lib/turn-body-flush.ts).
      const patchToolRow = (patch: Partial<ToolCall>) => {
        if (!toolRowId) return;
        updateToolCallFields(sessionKey, toolCallId, patch, { rowId: toolRowId });
        patchLiveTool(sessionKey, toolCallId, patch);
      };
      // A SEND CONFIRMATION WHOSE TURN DIED WITH THE SERVER. The register row
      // kept the message and the chat row it was painted on; with no live leg
      // to collect the yes, the server sends from the row, as the card's
      // `answerTo` road does. A live leg still takes the answer first.
      if (response.kind === 'questions' && toolRowId && !askStillPolled(sessionKey)) {
        // The click is bound to the MESSAGE it was painted with, not to the
        // chat row: two sends of one model message can share a row, and the
        // question text ends with the fingerprint that tells them apart.
        const answers = (response.answers || {}) as Record<string, unknown>;
        // The question and the answer are read from the SAME entry. A mail
        // click always carries text.
        const entry = Object.entries(answers).find((e): e is [string, string] => typeof e[1] === 'string');
        const said = entry?.[1];
        const verdict = answerMailFromChat(sessionKey, toolCallId, entry ? [entry[0]] : [], entry?.[1] ?? '');
        if (verdict === 'empty') return json({ error: 'The answer carries no text. Nothing was sent.', code: 'mail_answer_empty' }, 400);
        // A message the register already settled (an old tab clicking again)
        // answers as done and writes nothing: the provider path would fail and
        // paint `error` on a mail that left.
        if (verdict === 'settled') return json({ ok: true, deliveredAs: 'register' });
        // The panel shows a message that is not the one waiting on this row:
        // nothing is sent, and the person is told.
        if (verdict === 'mismatch') {
          return json({ error: 'This confirmation is about another message than the one waiting. Nothing was sent.', code: 'mail_question_mismatch' }, 409);
        }
        if (verdict === 'answered' && said !== undefined) {
          const submittedAt = new Date().toISOString();
          const answered = { kind: 'questions' as const, answers: answers as Record<string, string>, submittedAt };
          patchToolRow({ status: 'success', userResponse: answered });
          broadcastToAll({
            type: 'stream:tool_update', sessionKey, topicId: getTopicBySessionKey(sessionKey)?.id, toolCallId,
            status: 'success', userResponse: answered,
          });
          return json({ ok: true, submittedAt, deliveredAs: 'register' });
        }
      }
      // A GOOGLE CONFIRMATION WHOSE TURN IS GONE: a late click (an old tab) must
      // not reach the provider, which fails it with a 503. Nothing was sent.
      const clicked = response.kind === 'questions' && toolRowId && !askStillPolled(sessionKey)
        ? storedToolCall(recentRows, toolCallId, decodeCol) : null;
      if (clicked && isGoogleCallTool(clicked.name) && (clicked.askerGone === true || clicked.error === CONFIRM_EXPIRED_ERROR)) {
        if (clicked.status === 'waiting_for_input') {
          patchToolRow({ status: 'error', error: CONFIRM_EXPIRED_ERROR });
          broadcastToAll({
            type: 'stream:tool_result', sessionKey, topicId: getTopicBySessionKey(sessionKey)?.id, toolCallId,
            status: 'error', error: CONFIRM_EXPIRED_ERROR,
          });
        }
        return json({ error: CONFIRM_EXPIRED_ERROR, code: 'confirm_expired' }, 409);
      }
      const answeringBridgeAsk = response.kind === 'questions' && (hasPendingAsk(sessionKey) || askRowId !== null);
      if (answeringBridgeAsk) {
        // AND THE ANSWER NAMES THE QUESTION, here too.
        //
        // The rendez-vous is keyed by SESSION, not by question: until now an
        // open ask was enough, and the `toolCallId` of the clicked panel only
        // decided WHETHER that row is a bridge panel, never FOR WHICH question.
        // With two panels on screen - the send confirmation that is waiting,
        // and the generic ask the gate parks whose form the stream detector has
        // already painted - the yes given to the generic one was delivered to
        // the SEND: measured with both real routes and no card, the send refused
        // with "the answer that came back was not about this message" and the
        // generic question stayed unanswered. One click, two questions damaged.
        //
        // The board road already has this rule (`answerTo`, routes/tasks.ts):
        // the yes belongs to THAT question. When nobody named a panel
        // (`undefined`) the answer is delivered as it always was - that is the
        // generic leg, which only reaches the wait when no confirmation of this
        // session holds the gate's lock, so its question is the only one that
        // can be waiting.
        //
        // Since 30/09 the rule is total: the click is bound to the panel's id
        // from here to the model (`routeAnswer`). A live leg takes it only if it
        // is the leg of THAT question; an answer to a question whose asker is
        // gone never goes to another question's leg (it went, and the model
        // read the answer to A as the result of B), it is queued as a message.
        const asked: StoredQuestionCall | null = askRowId ? storedToolCall(recentRows, toolCallId, decodeCol) : null;
        const open = openAskIdentity(sessionKey);
        const route = routeAnswer({
          toolCallId,
          clicked: asked,
          open,
          legCallId: open && !open.toolCallId ? liveQuestionCallId(recentRows, open.questions, decodeCol) : null,
        });
        if (route === 'not-current') {
          // Nothing delivered and NO wait killed: the live one stays live and
          // the person can still answer the right panel. The 409 reaches the
          // form as an inline error (`ToolInputForm` shows the ApiError
          // message), which is the opposite of the silence it replaces. The
          // same for a panel already answered or ended (another window, a
          // phone that reconnected): delivering it would reopen a closed row
          // and hand the model an answer to nothing.
          return json({ error: ASK_NOT_CURRENT_LINE, code: "ask_not_current" }, 409);
        }
        const picked = (response.answers || {}) as Record<string, string>;
        // A PICK THAT NAMES JOBS SWITCHES THEM ON, in the person's name (SCHED-16). With a key registered the
        // app is told `person_only` and sends the answer again, signed. An agent's answer is only an answer.
        const switches = asked && ctx.chatJobs ? jobsInAnswer(asked.args, picked) : [];
        const own = switches.length > 0 && await isPersonForOwnSetting(req, db);
        if (switches.length > 0 && !own && isPersonByInterface(req, db)) {
          return json(personOnlyBody("switching scheduled jobs on"), 403);
        }
        const answers = { ...picked };
        const jobSwitches: JobSwitchOutcome[] = [];
        if (own) {
          const author = resolveRequestSigner(req, db).author;
          for (const s of switches) {
            const outcomes = ctx.chatJobs!.switchOn(s.jobIds, asked!.startedAt, author);
            jobSwitches.push(...outcomes);
            // Under the answer, so the person and the model both read what happened.
            answers[s.question] = `${picked[s.question]}\n${switchNote(outcomes)}`;
          }
        }
        const submittedAt = new Date().toISOString();
        const normalised = {
          kind: 'questions' as const,
          answers,
          metadata: response.metadata as Record<string, unknown> | undefined,
          submittedAt,
        };
        const topic = getTopicBySessionKey(sessionKey);
        // THE ASKER IS GONE: the turn that asked ended, the server restarted
        // under it, its child died. The question stayed open on purpose, and
        // the answer reaches the model as the next user message with the
        // question quoted (`lib/question-outlives-asker.ts`). The row says
        // `queued` BEFORE anything is sent: the panel reads "answered, on its
        // way", and a restart finds the answer owed (`lib/answer-relay.ts`).
        // No ask is ended here: an open one belongs to another question.
        const deliverAsMessage = (late: Record<string, string>) => {
          const queuedResponse = { ...normalised, answers: late };
          // With its entry in `owed_answers`, in one transaction: the boot
          // loads owed answers from there, whatever the question's age.
          ctx.db.transaction(() => {
            patchToolRow({ status: 'success', userResponse: queuedResponse, answerRelay: 'queued' });
            if (toolRowId) markAnswerOwed(ctx.db, { toolCallId, sessionKey, rowId: toolRowId });
          })();
          broadcastToAll({
            type: 'stream:tool_update', sessionKey, topicId: topic?.id, toolCallId,
            status: 'success', userResponse: queuedResponse, answerRelay: 'queued',
          });
          answerRelay.enqueue({
            sessionKey, toolCallId, rowId: toolRowId,
            content: answerAsNextMessage(questionTexts(asked), late),
          });
        };
        // A PERSON'S ANSWER THAT NAMES CARDS IS THEIR OK ON THEM (card 0f97cbaa). Only when the
        // request is the person's (the interface, no agent credential): an agent answering its own
        // panel delivers the answer, never an approval. Best effort: the answer is delivered anyway.
        const approveNamedCards = async (): Promise<CardApprovalOutcome[]> => {
          const approve = ctx.approveCardAsPerson;
          if (!asked || !approve || !isPersonByInterface(req, db)) return [];
          const outcomes: CardApprovalOutcome[] = [];
          for (const a of approvalsInAnswer(asked.args, picked)) {
            try { outcomes.push(await approve({ taskId: a.taskId, content: approvalComment(a, topic?.name), sessionKey })); }
            catch (err) { outcomes.push({ taskId: a.taskId, outcome: "held", reason: err instanceof Error ? err.message : String(err) }); }
          }
          return outcomes;
        };
        if (route === 'message') {
          deliverAsMessage(answers);
          const cardApprovals = await approveNamedCards();
          return json({ ok: true, submittedAt, deliveredAs: 'message', ...(cardApprovals.length ? { cardApprovals } : {}), ...(jobSwitches.length ? { jobSwitches } : {}) });
        }
        // Unblock the bridge handler → it returns the answers as its tool
        // result → the CLI resumes the turn. Bound to this panel and its
        // questions: only a leg of this question collects it from the buffer,
        // and if none ever does (its asker died unmarked, or after the check
        // above) the buffer hands it to the delivery as a message instead of
        // dropping it.
        deliverAnswer(sessionKey, answers, {
          toolCallId,
          ...(asked ? { questions: questionTexts(asked) } : {}),
          onUnclaimed: deliverAsMessage,
        });
        // Forget the provider's pending entry so a reattach REPLAY won't
        // re-open the panel for an already-answered question. We intentionally
        // do NOT call resumeWithToolResponse — the bridge return is the result.
        try { resolveProvider(topic).clearPendingInput?.(sessionKey, toolCallId); } catch { /* provider gone; nothing to clear */ }
        // On the panel's own row: a question asked by a turn the watchdog had
        // already closed sits above the sweep's notice, and the last row does
        // not carry it (card 1046df0b). No row carries it: the answer is
        // delivered all the same, and nothing is written on the last row.
        patchToolRow({
          status: 'running',
          userResponse: normalised,
        });
        broadcastToAll({
          type: 'stream:tool_update',
          sessionKey,
          topicId: topic?.id,
          toolCallId,
          // THE STATUS TRAVELS, or the panel never switches off. The call
          // above writes it to the DB and this announcement used to stay
          // silent about it: the client entered only when a `partialResult`
          // was present, so the transition reached nobody and the form sat on
          // its spinner until a reload. See `toolUpdatePatch` on the client.
          status: 'running',
          userResponse: normalised,
        });
        const cardApprovals = await approveNamedCards();
        return json({ ok: true, submittedAt, ...(cardApprovals.length ? { cardApprovals } : {}), ...(jobSwitches.length ? { jobSwitches } : {}) });
      }

      // --- Approvazione di un piano ---
      // Non c'è nessun tool sospeso da sbloccare: il turno è già finito, e la
      // domanda l'ha messa Topics a fine turno perché la CLI in plan mode non
      // ha più `ExitPlanMode` per chiederla (vedi server/lib/plan-approval.ts).
      // Qui si registra solo la risposta; a far ripartire il lavoro è il client,
      // che manda un turno nuovo con l'autonomia giusta — la stessa strada di
      // qualunque altro messaggio, invece di un secondo modo di avviare turni.
      if (response.kind === 'questions' && isPlanApprovalAnswer(response)) {
        const submittedAt = new Date().toISOString();
        const topicForPlan = getTopicBySessionKey(sessionKey);
        patchToolRow({
          status: 'success',
          userResponse: { ...response, submittedAt },
        });
        broadcastToAll({
          type: 'stream:tool_update',
          sessionKey,
          topicId: topicForPlan?.id,
          toolCallId,
          // This is the ONLY announcement that will ever arrive: the plan
          // hangs off a tool already finished, which Topics back-marks at the
          // end of the turn, so no provider will emit a `stream:tool_result`
          // for this id. Without the status in here the plan panel spun
          // forever while the new turn scrolled underneath.
          status: 'success',
          userResponse: { ...response, submittedAt },
        });
        return json({ ok: true, submittedAt });
      }

      // Provider lookup mirrors abort: O(1) by sessionKey instead of a topics scan.
      const topic = getTopicBySessionKey(sessionKey);
      const provider = resolveProvider(topic);
      if (!provider.connected || !provider.resumeWithToolResponse) {
        // Fail the tool fast — the route never leaves a waiting_for_input
        // status orphaned on the row.
        const errMsg = provider.resumeWithToolResponse
          ? `provider ${provider.name} is not connected`
          : `provider ${provider.name} does not support user input`;
        patchToolRow({
          status: 'error',
          error: errMsg,
        });
        broadcastToAll({
          type: 'stream:tool_result',
          sessionKey,
          topicId: topic?.id,
          toolCallId,
          status: 'error',
          error: errMsg,
        });
        return errorResponse(503, errMsg);
      }

      const submittedAt = new Date().toISOString();
      // Normalize the payload — accept partial shapes from the client so
      // a forgetful caller (no `submittedAt`) still gets a record we can
      // persist and replay.
      const normalised =
        response.kind === 'questions'
          ? {
              kind: 'questions' as const,
              answers: (response.answers || {}) as Record<string, string>,
              metadata: response.metadata as Record<string, unknown> | undefined,
              submittedAt,
            }
          : response.kind === 'elicitation'
            ? { kind: 'elicitation' as const, value: response.value, submittedAt }
            : response.kind === 'raw'
              ? { kind: 'raw' as const, text: String(response.text ?? ''), submittedAt }
              : null;
      if (!normalised) {
        return errorResponse(400, `unsupported response kind: ${String(response.kind)}`);
      }

      try {
        await provider.resumeWithToolResponse(sessionKey, toolCallId, normalised);
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        // Provider rejected (no pending input, process dead, stdin write
        // failed). Flag the tool as errored so the UI unblocks; the next
        // user turn can retry from scratch.
        patchToolRow({
          status: 'error',
          error: msg,
        });
        broadcastToAll({
          type: 'stream:tool_result',
          sessionKey,
          topicId: topic?.id,
          toolCallId,
          status: 'error',
          error: msg,
        });
        // 404 specifically for "no pending input" so the client can show
        // a friendly "this question was already answered" toast.
        const status = /no pending input/i.test(msg) ? 404 : 502;
        return errorResponse(status, msg);
      }

      patchToolRow({
        status: 'running',
        userResponse: normalised,
      });
      broadcastToAll({
        type: 'stream:tool_update',
        sessionKey,
        topicId: topic?.id,
        toolCallId,
        // No partialResult - this is just a status transition. The next
        // tool_result event will carry the actual content from the model.
        //
        // But the transition NOW travels. This announcement used to carry the
        // id alone, and the client entered only when a `partialResult` was
        // present: the transition never arrived, and the panel sat on its
        // spinner for the whole duration of the tool instead of an instant.
        status: 'running',
        userResponse: normalised,
      });

      return json({ ok: true, submittedAt });
    }

    return null;
  };
}
