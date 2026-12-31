/**
 * `GET  /api/topics/:id/deletion`        → what «delete forever» would remove, and a single-use token.
 * `GET  /api/topics/:id/deletion/files`  ?token= → the names of its files (reads the whole database).
 * `POST /api/topics/:id/deletion`        { token, cards? } → removes it, or says which piece would not go.
 *
 * A PERSON'S GESTURE. Refused to anything that says it is not a person: the
 * server's own requests (scheduled jobs, sweeps), an agent credential (the MCP
 * bridge), a session token, a self-declared agent, and a request with no
 * browser `Origin`. There is no agent tool for it. The POST is also signed once
 * a person key is registered (`isPersonForOwnSetting`).
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { shownFolder } from "../lib/chat-mentions";
import { clearWatches } from "../lib/chat-rows";
import { moveToTrash, type TrashResult } from "../../scripts/lib/git/trash";
import type { AppContext, RouteHandler, Topic } from "../types";
import type { AIProvider } from "../providers";
import { registryHome } from "../agents/registry";
import { agentAuthOk } from "../lib/agent-auth";
import { internalRequest, isInternalRequest } from "../lib/abort-cause";
import { cancelAsk } from "../lib/ask-user-bridge";
import { defaultTranscriptHomes } from "../lib/chat-transcripts";
import { instanceEntryPath, TOPIC_MEMORY } from "../../scripts/lib/instance-files";
import { claudeMemoryDir } from "../lib/native-parity";
import { isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import { claimedSessionKey, SESSION_TOKEN_HEADER, sessionTokenPath } from "../../scripts/lib/bridge/session-token";
import { parkTopicSession } from "../lib/session-parking";
import { keeperDirFor } from "../lib/transcript-keeper";
import { clearSnapshots } from "../context/snapshots";
import { resolveContextIdForTopic } from "../browser-tool-dispatcher";
import { archiveTopicFully } from "../services/archive-topic";
import { chatSubagents, deleteChatForever, surveyChatDeletion, surveyChatFiles, type DeleteChatDeps } from "../services/delete-chat";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { usesSystemTrash } from "../../scripts/lib/git/topics-trash";
import { isGlobalOrchestratorTopic } from "../services/global-orchestrator-session";
import { recordRetirement } from "../services/retirement";
import { turnInLine } from "../services/turn-ceiling";
import { dropTurnCheckpoints } from "../services/turn-checkpoints";
import { defaultMemoryStoresDeps, loadStores } from "./memory-stores";
import { purgeTopicFromUiState } from "./topics-ui-state";
import { SEND_NOW_STOP_CAUSE } from "../../shared/types";
import type { DeletionFiles, DeletionPreview, DeletionRequest } from "../../shared/delete-chat";

const TOKEN_TTL_MS = 10 * 60_000;
const STOP_WAIT_MS = 15_000;

let trashForTests: ((path: string) => Promise<TrashResult>) | null | undefined;

/** @internal Test seam: a test never fills the Trash of whoever runs it. `undefined` gives the system's back. */
export function setDeleteChatTrashForTests(trash: typeof trashForTests): void {
  trashForTests = trash;
}

let startupDirForTests: string | null = null;

/** @internal Test seam: a test never reads the LaunchAgents of whoever runs it. */
export function setDeleteChatStartupDirForTests(dir: string | null): void {
  startupDirForTests = dir;
}

const systemTrash = () => (usesSystemTrash() ? (path: string) => moveToTrash(path) : null);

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
  /** `files`: what the person was shown, set by the files request. */
  const tokens = new Map<string, { topicId: string; expiresAt: number; files?: ReadonlySet<string> }>();
  const running = new Set<string>();
  // A boot step: the routes of the chats come up even when it cannot run.
  try {
    clearWatches(db);
  } catch (err) {
    console.warn("[delete-chat] the watches of a dead deletion stay until the next one:", err);
  }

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
      startupDir: startupDirForTests ?? join(homedir(), "Library", "LaunchAgents"),
      channelsHome: registryHome(),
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
    trash: trashForTests === undefined ? systemTrash() : trashForTests,
    stopWork,
    closeChat: (topicId) => archiveTopicFully({
      getTopicById, saveSingleTopic: ctx.saveSingleTopic, loadUnread: ctx.loadUnread,
      saveUnreadEntries: ctx.saveUnreadEntries, broadcastToAll,
      purgeFromUiState: (id) => purgeTopicFromUiState(db, broadcastToAll, id, deps.destroyBrowserContext),
      parkClaudeSession: parkTopicSession,
      recordRetirement: (id, at) => recordRetirement(db, "topic", id, at, "delete"),
      cancelPendingAsk: cancelAsk,
      // Its files were judged one by one: what stayed in the evidence folder must not follow it to the Trash.
      announceArchived: () => {},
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

  const grantOf = (token: unknown, topicId: string) => {
    const grant = typeof token === "string" ? tokens.get(token) : undefined;
    return grant && grant.topicId === topicId && grant.expiresAt >= Date.now() ? grant : null;
  };
  const expired = () => json({ error: "the confirmation has expired: open it again", code: "confirmation_required" }, 409);
  /** The name the person knows: an upload is stored behind the time it arrived. */
  const shown = (path: string) => ({
    name: path.startsWith(resolve(ctx.UPLOADS_DIR) + sep) ? basename(path).replace(/^\d{13}-/, "") : basename(path),
    folder: shownFolder(path),
  });

  /** The chat of a request that may go on, or the answer that stops it. */
  const chatOf = (req: Request, id: string): { topic: Topic } | { response: Response } => {
    const refused = refusal(req);
    if (refused) return { response: refused };
    const topic = getTopicById(id);
    if (!topic) return { response: json({ error: "Topic not found" }, 404) };
    if (isGlobalOrchestratorTopic(db, topic.id)) {
      return { response: json({ error: "the global coordinator cannot be deleted", code: "orchestrator_topic_invariant" }, 403) };
    }
    return { topic };
  };

  return async function deleteChatRoutes(req, url, pathname, method) {
    const filesParams = matchRoute(pathname, "/api/topics/:id/deletion/files");
    if (filesParams && method === "GET") {
      const found = chatOf(req, filesParams.id);
      if ("response" in found) return found.response;
      const grant = grantOf(url.searchParams.get("token"), found.topic.id);
      if (!grant) return expired();
      const files = await surveyChatFiles(serviceDeps(), found.topic);
      grant.files = new Set(files.own);
      grant.expiresAt = Date.now() + TOKEN_TTL_MS;
      const sharedFiles = [
        ...files.shared.map(shown),
        ...files.startup.map((p) => ({ ...shown(p), reason: "startup" as const })),
        ...files.brokenLinks.map((p) => ({ ...shown(p), reason: "brokenLink" as const })),
      ];
      return json({ files: files.own.map(shown), sharedFiles } satisfies DeletionFiles);
    }

    const params = matchRoute(pathname, "/api/topics/:id/deletion");
    if (!params || (method !== "GET" && method !== "POST")) return null;
    // Before the body is read and before the token is spent: a refusal is retried signed.
    if (method === "POST" && !refusal(req) && !(await isPersonForOwnSetting(req, db))) {
      return json(personOnlyBody("deleting a chat forever"), 403);
    }
    const found = chatOf(req, params.id);
    if ("response" in found) return found.response;
    const { topic } = found;

    if (method === "GET") {
      const survey = surveyChatDeletion(serviceDeps(), topic);
      for (const [t, v] of tokens) if (v.expiresAt < Date.now()) tokens.delete(t);
      const token = randomBytes(16).toString("hex");
      tokens.set(token, { topicId: topic.id, expiresAt: Date.now() + TOKEN_TTL_MS });
      return json({
        topicId: topic.id,
        name: topic.name,
        messages: survey.messages,
        openCards: survey.openCards,
        childChats: survey.childChats,
        turnRunning: survey.turnRunning,
        subagents: survey.subagents,
        runningSubagents: survey.runningSubagents,
        trash: survey.trash,
        memoryCards: survey.cards.cards,
        cardsWithoutOrigin: survey.cards.withoutOrigin,
        unreachableEngines: survey.unreachableEngines,
        token,
      } satisfies DeletionPreview);
    }

    const body = (await readJSON(req)) as Partial<DeletionRequest> | null;
    const grant = grantOf(body?.token, topic.id);
    // Without the files request nothing was listed, so nothing was confirmed.
    if (!grant?.files) return expired();
    // Before anything is stopped: its row and transcript would go while it works.
    if (chatSubagents(db, topic.sessionKey).running) {
      return json({ error: "a sub-agent of this chat is still working", code: "subagents_running" }, 409);
    }
    tokens.delete(body!.token!);
    if (running.has(topic.id)) return json({ error: "this chat is already being deleted", code: "already_running" }, 409);
    running.add(topic.id);
    try {
      const cards = (Array.isArray(body!.cards) ? body!.cards : [])
        .filter((c) => typeof c?.storeId === "string" && typeof c?.file === "string");
      const result = await deleteChatForever(serviceDeps(), topic, { cards, files: grant.files });
      if (!result.ok) {
        const { ok: _ok, ...outcome } = result;
        return json({ error: "the chat was not deleted", code: "delete_incomplete", ...outcome }, 500);
      }
      broadcastToAll({ type: "topic:deleted", topicId: topic.id, sessionKey: topic.sessionKey });
      return json({ ok: true });
    } finally {
      running.delete(topic.id);
    }
  };
}
