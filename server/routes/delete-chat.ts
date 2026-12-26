/**
 * `GET  /api/topics/:id/deletion`  → what «delete forever» would remove, and a single-use token.
 * `POST /api/topics/:id/deletion`  { token, cards? } → removes it, or says which piece would not go.
 *
 * A PERSON'S GESTURE. Refused to anything that says it is not a person: the
 * server's own requests (scheduled jobs, sweeps), an agent credential (the MCP
 * bridge), a session token, a self-declared agent, and a request with no
 * browser `Origin`. There is no agent tool for it.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { AppContext, RouteHandler, Topic } from "../types";
import type { AIProvider } from "../providers";
import { agentAuthOk } from "../lib/agent-auth";
import { internalRequest, isInternalRequest } from "../lib/abort-cause";
import { cancelAsk } from "../lib/ask-user-bridge";
import { defaultTranscriptHomes } from "../lib/chat-transcripts";
import { instanceEntryPath, TOPIC_MEMORY } from "../lib/instance-files";
import { claudeMemoryDir } from "../lib/native-parity";
import { claimedSessionKey, SESSION_TOKEN_HEADER, sessionTokenPath } from "../lib/session-token";
import { parkTopicSession } from "../lib/session-parking";
import { keeperDirFor } from "../lib/transcript-keeper";
import { clearSnapshots } from "../context/snapshots";
import { resolveContextIdForTopic } from "../browser-tool-dispatcher";
import { archiveTopicFully } from "../services/archive-topic";
import { deleteChatForever, surveyChatDeletion, type DeleteChatDeps } from "../services/delete-chat";
import { topicsHome } from "../services/daemon-state";
import { isGlobalOrchestratorTopic } from "../services/global-orchestrator-session";
import { recordRetirement } from "../services/retirement";
import { turnInLine } from "../services/turn-ceiling";
import { dropTurnCheckpoints } from "../services/turn-checkpoints";
import { defaultMemoryStoresDeps, loadStores } from "./memory-stores";
import { purgeTopicFromUiState } from "./topics-ui-state";
import { SEND_NOW_STOP_CAUSE } from "../../shared/types";
import type { DeletionPreview, DeletionRequest } from "../../shared/delete-chat";

const TOKEN_TTL_MS = 10 * 60_000;
const STOP_WAIT_MS = 15_000;

export function createDeleteChatRoutes(
  ctx: AppContext,
  deps: {
    resolveProvider: (topic?: Topic | null) => AIProvider;
    /** The `POST /api/chat/abort` route. */
    abortRoute: RouteHandler;
    stopTopicProcesses?: (topicId: string) => void;
    destroyBrowserContext?: (contextId: string) => Promise<void> | void;
  },
): RouteHandler {
  const { db, json, matchRoute, readJSON, getTopicById, broadcastToAll, activeStreams } = ctx;
  const tokens = new Map<string, { topicId: string; expiresAt: number }>();
  const running = new Set<string>();

  const turnRunning = (sessionKey: string) => activeStreams.has(sessionKey) || turnInLine(sessionKey);

  async function stopWork(topic: Topic): Promise<void> {
    cancelAsk(topic.sessionKey, "la chat e' stata eliminata"); // allow-italian: user-facing reason shown in the chat
    if (activeStreams.has(topic.sessionKey)) {
      // `send-now` stops this turn only: the child chats keep working, detached.
      const url = new URL("http://localhost/api/chat/abort");
      const req = internalRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionKey: topic.sessionKey, cause: SEND_NOW_STOP_CAUSE }),
      });
      await deps.abortRoute(req, url, url.pathname, "POST");
    }
    deps.stopTopicProcesses?.(topic.id);
    // Kills the engine's process: left alive it would write its transcript back.
    // An engine that is not configured any more has no process to kill.
    let provider: AIProvider | null = null;
    try { provider = deps.resolveProvider(topic); }
    catch (err) { console.warn(`[delete-chat] ${topic.sessionKey}: no engine to stop:`, err); }
    await provider?.resetSession?.(topic.sessionKey);
    const until = Date.now() + STOP_WAIT_MS;
    while (turnRunning(topic.sessionKey) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  }

  const serviceDeps = (): DeleteChatDeps => ({
    db,
    roots: {
      uploadsDir: ctx.UPLOADS_DIR,
      contextDir: ctx.CONTEXT_DIR,
      mediaDirs: [...new Set([join(ctx.APP_DATA_DIR, "media"), join(topicsHome(), "media")])],
    },
    topicMemoryDir: instanceEntryPath(TOPIC_MEMORY, { stateDir: ctx.STATE_DIR }),
    legacySessionsDir: ctx.SESSIONS_DIR,
    legacyMessagesFile: (sessionKey) => join(ctx.MESSAGES_DIR, `${sessionKey.replace(/[^a-zA-Z0-9_:-]/g, "_")}.json`),
    sessionTokenFile: (sessionKey) => sessionTokenPath(topicsHome(), sessionKey),
    transcripts: defaultTranscriptHomes(keeperDirFor(db)),
    memoryStores: () => loadStores(defaultMemoryStoresDeps()),
    memoryHome: (topic) => {
      const cwd = ctx.resolveTopicCwd(topic);
      return cwd ? claudeMemoryDir(cwd) : null;
    },
    // A context shared with other chats names nobody's screenshots.
    browserContextOf: (topic) => {
      const id = resolveContextIdForTopic(topic);
      return id === topic.id ? id : null;
    },
    turnRunning,
    stopWork,
    closeChat: (topicId) => archiveTopicFully({
      getTopicById, saveSingleTopic: ctx.saveSingleTopic, loadUnread: ctx.loadUnread,
      saveUnreadEntries: ctx.saveUnreadEntries, broadcastToAll,
      purgeFromUiState: (id) => purgeTopicFromUiState(db, broadcastToAll, id, deps.destroyBrowserContext),
      parkClaudeSession: parkTopicSession,
      recordRetirement: (id, at) => recordRetirement(db, "topic", id, at, "delete"),
      cancelPendingAsk: cancelAsk,
    }, topicId),
    forget: async (topic) => {
      clearSnapshots(topic.id);
      if (topic.projectPath) await dropTurnCheckpoints(topic.projectPath, topic.sessionKey);
    },
  });

  function refusal(req: Request): Response | null {
    const notAPerson = isInternalRequest(req) || agentAuthOk(req) || claimedSessionKey(req) !== null
      || req.headers.has(SESSION_TOKEN_HEADER) || req.headers.has("x-topics-agent")
      || (req.method !== "GET" && !req.headers.get("origin"));
    return notAPerson ? json({ error: "only a person can delete a chat, from the app", code: "person_only" }, 403) : null;
  }

  return async function deleteChatRoutes(req, _url, pathname, method) {
    const params = matchRoute(pathname, "/api/topics/:id/deletion");
    if (!params || (method !== "GET" && method !== "POST")) return null;
    const refused = refusal(req);
    if (refused) return refused;
    const topic = getTopicById(params.id);
    if (!topic) return json({ error: "Topic not found" }, 404);
    if (isGlobalOrchestratorTopic(db, topic.id)) {
      return json({ error: "the global coordinator cannot be deleted", code: "orchestrator_topic_invariant" }, 403);
    }

    if (method === "GET") {
      const survey = await surveyChatDeletion(serviceDeps(), topic);
      for (const [t, v] of tokens) if (v.expiresAt < Date.now()) tokens.delete(t);
      const token = randomBytes(16).toString("hex");
      tokens.set(token, { topicId: topic.id, expiresAt: Date.now() + TOKEN_TTL_MS });
      return json({
        topicId: topic.id,
        name: topic.name,
        messages: survey.messages,
        files: survey.files.own.length,
        sharedFiles: survey.files.shared.length,
        childChats: survey.childChats,
        turnRunning: survey.turnRunning,
        memoryCards: survey.cards.cards,
        cardsWithoutOrigin: survey.cards.withoutOrigin,
        unreachableEngines: survey.unreachableEngines,
        token,
      } satisfies DeletionPreview);
    }

    const body = (await readJSON(req)) as Partial<DeletionRequest> | null;
    const grant = typeof body?.token === "string" ? tokens.get(body.token) : undefined;
    if (!grant || grant.topicId !== topic.id || grant.expiresAt < Date.now()) {
      return json({ error: "the confirmation has expired: open it again", code: "confirmation_required" }, 409);
    }
    tokens.delete(body!.token!);
    if (running.has(topic.id)) return json({ error: "this chat is already being deleted", code: "already_running" }, 409);
    running.add(topic.id);
    try {
      const cards = (Array.isArray(body!.cards) ? body!.cards : [])
        .filter((c) => typeof c?.storeId === "string" && typeof c?.file === "string");
      const result = await deleteChatForever(serviceDeps(), topic, { cards });
      if (!result.ok) {
        return json({ error: "the chat was not deleted", code: "delete_incomplete", failures: result.failures }, 500);
      }
      broadcastToAll({ type: "topic:deleted", topicId: topic.id, sessionKey: topic.sessionKey });
      return json({ ok: true });
    } finally {
      running.delete(topic.id);
    }
  };
}
