import type { ServerWebSocket } from "bun";
import type { Database } from "bun:sqlite";
import type { OutboundMessage } from "../shared/ws-outbound";
import type { Principal } from "./lib/grants-query";
import type { ChatJobs } from "./lib/chat-job-enable";
import type { ApproveCardAsPerson, ApprovableCardsFor } from "./lib/chat-card-approval";

// Re-export so existing imports `from "./types"` keep resolving.
export type { AskUserQuestionItem, UserInputSchema } from "../shared/types";

/**
 * What a guest can reach. TWO questions, because the fan-outs come in two
 * different shapes and a single answer does not cover both.
 *
 * `mayReceiveFrame` serves `broadcastToAll`, which sends everyone a frame that
 * carries (sometimes) the entity it talks about: there we look at the TYPE
 * first and then at the entity declared inside the frame.
 *
 * `mayReadTopic` serves the per-topic fan-outs, where the entity is NOT in the
 * frame but is the argument of the call. Asking the frame there would be wrong
 * twice over: many of those frames do not name the topic, and only the caller
 * knows the real one.
 */
export interface GuestBroadcastFilter {
  refreshSocketPrincipal?: (data: WSData) => void;
  mayReceiveFrame: (data: WSData, message: OutboundMessage) => boolean;
  mayReadTopic: (data: WSData, topicId: string) => boolean;
}

export interface SocketPrincipal {
  principals: Principal[];
  confined: boolean;
  rev: number;
}

export interface WSData {
  id: string;
  /**
   * The device this socket belongs to, when the connection arrives from outside
   * loopback. Stamped at upgrade - the only moment the headers (and therefore
   * the session cookie) are still readable: after that, a WebSocket is just a
   * pipe. It is used to say in the list which devices are connected RIGHT NOW,
   * which is a different fact from "authorised".
   * `null` = loopback, that is, the computer itself.
   */
  deviceId?: string | null;
  /**
   * What the pane calls itself on a browser socket (`?client=`), stable across
   * its reconnections and NOT an identity: it is namespaced under `deviceId` by
   * whoever uses it. Only the viewport arbiter does, to recognise the pane that
   * comes back. See client/src/lib/browserClientId.ts.
   */
  clientId?: string | null;
  /** Principal set stamped at upgrade and refreshed when its DB revision changes. */
  principal?: SocketPrincipal | null;
  /**
   * Is there a network between this socket and its peer? Stamped at upgrade,
   * the only moment the peer address is still available: after that a WebSocket
   * is just a pipe.
   *
   * It exists to decide whether a frame goes out compressed
   * (`server/lib/ws-compression.ts`). It is NOT `deviceId == null`: a remote
   * daemon can authenticate without being a paired device. And it is
   * not `isLocalTransport` either, which asks who we trust and counts the
   * tunnel as remote: here the tunnel is local, because the socket on the other
   * end belongs to `relay-client.ts` on this very machine.
   *
   * Absent means "not stamped", which is read as local: a socket nobody has
   * classified pays nothing.
   */
  remote?: boolean;
  /** The peer is WebKit, which fails compressed fragmented messages: its frames go out raw (`ws-compression.ts`). */
  webkitDeflate?: boolean;
  /** The socket of the desktop app running on this machine (OSLINK-02). */
  desktopShell?: boolean;
  /** When the socket was upgraded: the close line reports how long it lived. */
  openedAt?: number;
  focusedTopicId: string | null;
  /** P6: topics this connection currently has open; streaming deltas are routed
   *  only to clients that include the streaming topic. `undefined` until the
   *  client sends its first `subscribe` frame (such clients receive all deltas). */
  openTopicIds?: Set<string>;
  lastPong: number;
  terminalId?: string;
  /** Set when the socket was upgraded on /ws/voice/bridge: one phone call carried by a channel. */
  voiceBridge?: boolean;
  /** The call on a voice bridge socket, created at open. */
  _voice?: import("./services/voice-call/bridge").VoiceBridgeSession;
  _termHandler?: { message: (data: string | Buffer | ArrayBuffer) => void; close: () => void };
  /** Phase 30 BROWSER-CHAT-02 — set when WS upgraded on /ws/browser/:contextId. */
  browserContextId?: string;
  /** Phase 30 BROWSER-CHAT-02 — per-WS cleanup for screencast + CDP session. Called from websocket.close. */
  _browserCleanup?: () => Promise<void>;
  /** Task 052f53ef — pause/resume THIS viewer's screencast without dropping the
   *  WS. The web pane calls set_stream(false) when it renders a native <iframe>
   *  (no need for server frames) so the headless Chromium stops rendering, and
   *  set_stream(true) when it switches back to the stream (agent attaches / frame
   *  not framable). Keeps the WS open so agent_active still reaches the pane. */
  _browserSetStream?: (active: boolean) => void;
  /** Start this viewer's screencast again on a context that was rebuilt: the
   *  shared session it subscribed to went with the old one. */
  _browserRestartStream?: () => void;
  /** The address the viewer's pane said it shows, at upgrade time. */
  urlHint?: string;
  /** Is this viewer's pane ON SCREEN (`set_watching`)? This — and NOT the
   *  screencast pause — is what the cross-device viewer count
   *  (GET /api/browsers/:id/viewers) counts, so a phone with the tab in the
   *  background stops keeping the desktop's 'auto' pane in the shared session.
   *
   *  It used to be `_streamActive`, a mirror of set_stream that NOTHING ever
   *  wrote (declared, read by the count, never assigned — so the count silently
   *  included every socket). Wiring it to set_stream would have been worse than
   *  the dead field: WebRTC is the default transport and pauses the screencast
   *  while very much watching, which would have made a phone invisible and the
   *  auto-share never fire. Absent = watching (older client, or an agent
   *  socket). */
  _watching?: boolean;
  /** T1 DOM co-browse — true while THIS viewer renders the pane as a native rrweb
   *  DOM reconstruction (set_render:'dom') instead of the pixel stream. Used to
   *  ref-count DOM viewers per context so `dom_event` emission stops once the last
   *  one leaves (on close or set_render:'video'). Absent = video (the default). */
  _domRender?: boolean;
  /** Set when this WS registered as a Tauri native-executor (register_native_executor):
   *  a native pane that runs ops itself and NEVER views the server session. Excluded
   *  from the cross-device viewer count (GET /api/browsers/:id/viewers) so a solo
   *  native pane reads 0 other viewers — otherwise its own delegate connection would
   *  make 'auto' oscillate native↔shared every poll ("il browser si resetta"). */
  _nativeDelegate?: boolean;
  /** The socket opened with `?executor=1` (NATIVE_EXECUTOR_PARAM): a native
   *  pane's executor, which counts as an attached pane only once
   *  `_nativeDelegate` is set, and never needs the screencast. */
  expectsExecutor?: boolean;
  /** The socket opened with `?background=`: the executor of a page no window is showing. */
  backgroundHost?: import("../shared/browser-ws-messages").BackgroundHostKind;
  /** The viewer's last render_mode said a native pane hosted this context. */
  expectsNativeHost?: boolean;
  /** WebRTC shared-session transport — the set of webrtc-bridge peer ids this WS
   *  opened (one per RTCPeerConnection). Used on close to tell the sidecar to tear
   *  each peer down. Absent until the pane sends its first `webrtc_offer`. */
  _webrtcPeers?: Set<string>;
  /** Cross-window presence (WS-ephemeral, never persisted). Populated from the
   *  `hello` / `presence:announce` frames so the server can broadcast a full
   *  list of open windows + the topics each holds. `windowId` is the client's
   *  own stable id for this browser context; `windowLabel` is the Tauri window
   *  label (`detach-*`) when detached so peers can call `window_focus_label`. */
  windowId?: string;
  windowLabel?: string;
  detached?: boolean;
  /** The Space (group) this window hosts on its own (`?space=`). */
  presenceSpaceId?: string;
  presenceTopicIds?: string[];
  /** The chats with a box in the window's layout, when the client says. */
  shownTopicIds?: string[];
  presenceFocusedTopicId?: string;
  /** Every tab this window holds (chats, terminals, projects, browsers), as it
   *  describes them. `presenceTopicIds` stays the chat-only set that drives
   *  delta routing; this is what the sidebar groups under each window. */
  presenceTabs?: { id: string; type: string; title?: string }[];
}

// ─── Message types: declared in shared/, not here ──────────────────────
//
// ToolCallDetail, ToolCall and ContentBlock travel the wire AS THEY ARE and the
// client used to redeclare them line by line (identical but for the comments).
// One single declaration, in `shared/types.ts`.
export type { ToolCallDetail, ToolCall, ContentBlock } from "../shared/types";
// Only the two that are needed in scope below: `ToolCallDetail` is consumed by
// other modules via the re-export above, not by this file.
import type { ToolCall, ContentBlock } from "../shared/types";

/**
 * The row a RE-ADOPTED turn will keep writing to, plus the only thing the
 * caller cannot work out on its own: whether that row already carries a body
 * written before the restart (`reusedBody`) or was born just now. It is the
 * flag that decides whether the client has to empty the BUBBLE before the
 * replay rebuilds it - because the RECORD is no longer emptied. See
 * `reuseOrCreatePartialForReattach`.
 */
export interface ReattachedPartial extends StoredMessage {
  reusedBody: boolean;
}

/**
 * How much of a message the caller loading a thread actually needs.
 *
 * The two fat columns of the `messages` table are `blocks` and `tool_calls`:
 * 98% of the bytes (353 MB and 220 MB against 13 MB of text, on this machine as
 * of 2026-08-14). A caller that reads only role/content/partial/id, such as
 * context assembly which runs on EVERY turn, says `false` to both, and then
 * those columns are never even requested from SQLite. Both default to loaded.
 */
export interface ThreadLoadOpts {
  withBlocks?: boolean;
  withToolCalls?: boolean;
  /**
   * `false`: a closed row's tool output that lives in `message_tool_outputs`
   * is NOT read back; the tool call keeps `''` in its place and the
   * `movedOutput` mark that `leanMessagesForHistory` turns into `detailBytes`.
   * Only the history page asks for this, because it ships none of that text.
   * Partial rows always come back whole. Default: read back.
   *
   * A message read this way is for the wire only: written back, its rows
   * would keep marks whose text `saveLocalMessages` has just deleted with the
   * old rows.
   */
  withToolOutputs?: boolean;
}

/**
 * How an assistant row was closed, written by the same UPDATE that turns
 * `partial` off (migration 20260927091818, card a57e6d4d):
 *   - `done`: the row holds its whole text, a turn that completed or a row
 *     written in one piece (a regenerated reply, an import, a sub-agent report);
 *   - `stopped`: a Stop, the person's or the machine's;
 *   - `error`: the turn failed and the route closed it saying so;
 *   - `closed-outside`: something other than the turn closed it (the stale
 *     stream sweeper, a watchdog, the end of a reattach leg), and its process
 *     may still be alive;
 *   - `cut-by-restart`: the boot sweep closed it, its process was dead.
 * Absent on a row still open and on every row written before the column: the
 * readers keep the `latency_ms` rule for those.
 */
export type MessageEndReason = "done" | "stopped" | "error" | "closed-outside" | "cut-by-restart";

/** A message of the active thread seen without its text (`loadThreadSkeleton`). */
export interface ThreadSkeletonNode {
  id: string;
  partial: boolean;
  siblingCount: number;
  activeBranchIndex: number;
  /** Only with `forPrompts`: the role of the row... */
  role?: "user" | "assistant";
  /** ...and whether its text opens like a machine's (`MACHINE_TEXT_PREFIXES`: a user-role row that is not a prompt). */
  ctxPrefix?: boolean;
}

export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  endReason?: MessageEndReason;
  /**
   * Unified chronological timeline of content blocks. Populated for new
   * assistant messages produced by the streaming pipeline; absent on legacy
   * rows (the client falls back to bucket-rendering when missing).
   */
  blocks?: ContentBlock[];
  media?: string[];
  partial?: boolean;
  streamedAt?: string;
  planStatus?: 'approved' | 'rejected';
  parentId?: string | null;
  branchIndex?: number;
  siblingCount?: number;
  activeBranchIndex?: number;
  // Per-message footer metadata. Populated when a provider reports usage in
  // its final stream event (claude-code/codex). All optional —
  // older rows render no footer. Mirrors `client/src/types:ChatMessage`.
  /** Total stream wall-clock duration in milliseconds. */
  latencyMs?: number;
  /** Prompt/input tokens reported by the provider. */
  usagePromptTokens?: number;
  /** Completion/output tokens reported by the provider. */
  usageCompletionTokens?: number;
  /** Best-effort cost in USD cents (`Math.round(usd * 100)`). */
  costCents?: number;
  /**
   * The model that produced the turn (`claude-opus-5`, `gpt-4o`, …).
   *
   * The server knows it at the instant it computes `costCents` and used to
   * throw it away: what was left was the result of the price, not the input
   * that determined it. The day the price is wrong - and it happened, every
   * Opus billed at triple for months - without this field you cannot even know
   * which row needs correcting and by how much: remediation 077 had to DEDUCE
   * the rate by dividing the cost by the weighted shares, and that only holds
   * as long as no two models share the same price.
   *
   * `undefined` on rows older than migration 076: it cannot be reconstructed
   * from anywhere, and making it up would be worse than not knowing.
   */
  model?: string;
  /**
   * The BREAKDOWN of `usagePromptTokens`: how much of it was cache.
   *
   * It matters because the total on its own teaches nothing. In a long agentic
   * turn the same prompt gets re-read at every call to the model and the cache
   * becomes the overwhelming item: without breaking it out you see how much the
   * message cost, not what made it expensive. The provider sends the shares
   * separately - the server already computed them for the price and threw them
   * away.
   *
   * DISJOINT shares, same convention as `usage/pricing.ts`:
   * `usagePromptTokens = fresh + cacheRead + cacheCreation + cacheCreation1h`.
   * `cacheCreationTokens` does NOT include `cacheCreation1hTokens`.
   *
   * `undefined` ≠ 0: absent means "we do not know" (old row, a provider that
   * does not report usage, a turn aborted before the `result`), 0 means
   * "measured, no cache". Confusing the two would make it look as if millions of
   * cache tokens had never existed.
   */
  cacheReadTokens?: number;
  /** Five-minute cache writes (1.25x fresh input). */
  cacheCreationTokens?: number;
  /** ONE-HOUR cache writes (2x), a share disjoint from the previous one. */
  cacheCreation1hTokens?: number;
  /**
   * WHO wrote this message (migration 095).
   *
   * The person is the subject, the device is the credential the message came in
   * through: `server/lib/message-author.ts` derives them together from the
   * request's identity.
   *
   * `undefined` ≠ "nobody's": it means WE DO NOT KNOW - an assistant reply (the
   * author is a model), a turn imported from a CLI transcript, a row written
   * before 095. A profile that counts a person's prompts has to skip them, not
   * attribute them to itself.
   */
  authorPersonId?: string | null;
  authorDeviceId?: string | null;
  /**
   * The key the window minted for the send that stored this person's row
   * (`clientMessageId`, migration 20261003202540). Absent on every other row,
   * and on the rows written before that migration.
   */
  clientMessageId?: string;
}

// ─── Domain entities: declared in shared/, not here ────────────────────
//
// Topic, Project, Worktree, TopicsData and UnreadData used to live here and a
// SECOND time in `client/src/types/index.ts`, with the comment "Mirrors
// server/types.ts:X" as the only guarantee. It was not enough: `mcpPolicy` and
// `browserState` never made it to the other side, and `workspaceProjects` -
// which the SERVER is the one to put in the GET /api/topics response - was
// missing right here. Now there is one single declaration, in
// `shared/types.ts`, and this re-export keeps every existing
// `import type { Topic } from "./types"` valid.
export type { Topic, Project, Worktree, WorktreeSource, TopicsData, TopicsFilter, UnreadData } from "../shared/types";
// `export type { … } from` re-exports but does NOT bring the names into local
// scope, and `AppContext` below uses them. A separate import, not redundancy.
import type { Topic, Project, TopicsData, TopicsFilter, UnreadData } from "../shared/types";
import type { ServizioLicenza } from "../scripts/lib/licenza";

export interface ActiveStream {
  sessionKey: string;
  startedAt: string;
  isThinking: boolean;
  lastActivity: string;
  content: string;
  thinking: string;
  messageId: string;
  abortController?: AbortController;
  /**
   * Does this turn survive a server restart?
   *
   * `true` = it runs in a CHILD process (claude-code): the SIGTERM does not
   * touch it, the broker holds it, the re-adoption picks it back up. `false` =
   * it runs INSIDE this process (native `topics` runtime): when the process
   * dies, the turn dies. The `restart-when-idle` gate reads this field to decide
   * how long to wait - a turn nobody will pick back up deserves the long wait of
   * a card, not the minute granted to one that will be re-adopted.
   *
   * IT IS DECIDED HERE, when the stream opens, and not on every round of the
   * gate: a session's provider does not change for the duration of a turn, so
   * deriving it twice a second would be one query per tick for an answer that is
   * already known - and it would also be a second chance to answer differently
   * from the first.
   */
  survivesRestart: boolean;
  /**
   * Whether the turn's provider runs it in a process the broker re-adopts.
   * Not `survivesRestart`: that is also true for a chat the boot merely resumes
   * from scratch, and the restart gate read it as "comes back whole", so Codex
   * and ACP chats lost their grace minute and a land cut them.
   */
  brokerKeeps?: boolean;
  /**
   * Opened by a machine wake (sub-agent result, process exit, card outcome), not
   * by a person or an agent writing to the chat. Nobody watches such a turn, so
   * a question put on screen would sit there for hours and keep the session
   * "in flight" for everyone else. `ask_user_question` is refused on it.
   */
  unattended?: true;
  /** Panels of this unattended turn shown because a window had the chat open (`lib/watched-chat.ts`). */
  keptPanels?: Set<string>;
  /** The entry of another row's turn this one took the slot from (see `startStream`): it comes back at this one's end. */
  shadowed?: ActiveStream;
  /**
   * WHY NOTHING MOVES, for whoever connects mid-turn.
   *
   * `stream:retry` and `stream:slow` are broadcast once, when the wait starts.
   * A client that attaches AFTER that instant (topic reopened, tab switched
   * back, WS reconnect after a server hot-reload) only gets `stream:catchup`,
   * which used to carry the text and nothing about the wait: a 30 s backoff
   * read as a hung chat, which is exactly what those two frames exist to
   * prevent. So the wait is kept HERE, on the registry entry the catchup is
   * built from, and cleared where `stream:resumed` is broadcast.
   *
   * `retry` = the provider's API call failed transiently and it is waiting to
   * try again (native runtime only; `at` is epoch ms, so a client can compute
   * how much of `delayMs` is left). `slow` = the soft inactivity timeout fired
   * and the grace window is running. Both absent = the turn is flowing.
   */
  retry?: StreamRetryInfo;
  slow?: boolean;
  /**
   * The last output of each tool still running, by tool call id, for the
   * catch-up of a socket that opens mid-command. Memory only, never on disk;
   * the rules live in `lib/live-tool-tail.ts`.
   */
  liveToolTails?: Map<string, string>;
  /**
   * Set on a turn re-adopted after a restart that took its row back: the
   * timeline the replay has re-emitted so far. The row keeps the body written
   * before the restart until the replay reaches it (`reattachMerge.ts`), while
   * the frames that follow start over: whoever reads the turn in flight reads
   * this, or appends the replay to what it already contains.
   */
  replayedBlocks?: () => ContentBlock[];
}

/** The wait announced by `StreamHandler.onRetry`, plus WHEN it was announced. */
export interface StreamRetryInfo {
  /** The attempt that just failed, 1-based. */
  attempt: number;
  maxAttempts: number;
  /** Wait before the next attempt, in milliseconds. */
  delayMs: number;
  /** Short cause, e.g. `API 529`, `stream overloaded_error`, `network`. */
  reason: string;
  /** Epoch ms at which the wait started. */
  at: number;
}

export interface ErrorResponseOptions {
  log?: boolean;
  details?: unknown;
}

export interface AppContext {
  // Database
  db: Database;

  // Project + Worktree domain (Phase A · added at migration 016-018)
  projectStore: import("./services/project-store").ProjectStore;
  worktreeStore: import("./services/worktree-store").WorktreeStore;
  worktreeManager: import("./services/worktree-manager").WorktreeManager;
  /** Lazy closure: injected in server.ts after createProcessesRouter (task e3240a22). */
  worktreeGcDeps: import("./services/worktree-manager").WorktreeManagerGcDeps;
  // Multi-machine (Phase D · added at migration 020-021)
  machineStore: import("./services/machine-store").MachineStore;
  /**
   * How this machine talks to a paired node (MACHINE-02). Optional so the
   * router builds the real one (global fetch, wall clock) when nobody injects
   * it, and a test hands in one with a fake fetch: the pairing handshake must
   * be provable without a second server on the network.
   */
  nodeClient?: import("./services/node-client").NodeClient;
  /**
   * The road to a node's runs that the card lane uses too, «Cloud Claude»
   * included (its own client and token): what a sub-agent route needs to
   * read or stop a child running on a node. Unset until the server wires it.
   */
  remoteNode?: {
    readRun: import("./services/node-client").NodeClient["readRun"];
    cancelRun: import("./services/node-client").NodeClient["cancelRun"];
    /** Starts a child's run there (SUBAGENT-27/28): never routed to the cloud lane, a child has no task for it. */
    createRun: import("./services/node-client").NodeClient["createRun"];
    /** Fetches the child's returning branch bundle (SUBAGENT-26/28), same restriction as `createRun`. */
    fetchBundle: import("./services/node-client").NodeClient["fetchBundle"];
    /** The Claude ids a paired node can run, to resolve a child's model alias there. */
    codingModels: import("./services/node-client").NodeClient["codingModels"];
    baseUrlOf: (machineId: string) => string | null;
    tokenOf: (machineId: string) => string | null;
  };

  // Paths
  PORT: number;
  TOPICS_FILE: string;
  UNREAD_FILE: string;
  PUBLIC_DIR: string;
  UPLOADS_DIR: string;
  CONTEXT_DIR: string;
  /** App data root (media/, workspace/, agents/): `resolveAppDataDir` in lib/data-dir.ts. */
  APP_DATA_DIR: string;
  SESSIONS_DIR: string;
  MESSAGES_DIR: string;
  BASE_DIR: string;
  /** Writable root for mutable state. Equals BASE_DIR in dev / under the prod
   *  LaunchAgent; in a packaged app it is a writable per-user dir because
   *  BASE_DIR (inside the read-only .app bundle) cannot be written. */
  STATE_DIR: string;

  // State
  activeStreams: Map<string, ActiveStream>;
  /** Whether a turn is open on a session, from every source (`lib/turn-ledger.ts`). Optional for test contexts. */
  turnLedger?: import("./lib/turn-ledger").TurnLedger;
  /** What each open turn is doing right now (`lib/stream-action-feed.ts`), for a socket that connects mid-turn. Optional for test contexts. */
  currentStreamActions?: () => import("./lib/stream-action-feed").StreamActionPayload[];
  wsClients: Set<ServerWebSocket<WSData>>;
  /** Every open transport, exclusively for device revocation; never broadcast. */
  deviceSockets: Set<ServerWebSocket<WSData>>;

  // Utils
  // `OutboundMessage` (not `object`) binds the `type` to the schema registry: a
  // broadcast with a type nobody has modelled does not compile.
  broadcast: (message: OutboundMessage, exclude?: ServerWebSocket<WSData>) => void;
  /** To ONE device only, all of its sockets. The opposite of a filtered
   *  broadcast: used when the recipient is known and the frame carries no
   *  entity to filter on (see `auth:shares-changed`). */
  sendToDevice: (deviceId: string, message: OutboundMessage) => void;
  /** A frame to every window of one person (never a guest's); returns how many it reached. */
  sendToPerson: (personId: string, message: OutboundMessage) => number;
  /**
   * Where the relay lives, and this machine's two names. `baseUrl: null` = off,
   * and then the "share outside the network" gesture is not offered at all.
   *
   * `relayId` is the one that goes in the links; `installationId` is the one the
   * licence is tied to and must never end up in a URL. They are separate on
   * purpose: when they were the same value, showing one gave the other away
   * (`shared/relay-identita.ts`). The SECRET is not here, and must not get here
   * - this object is served by `/api/auth/relay`.
   */
  /**
   * How many Claude sessions are open OUTSIDE Topics - a terminal, another
   * harness. The census already keeps them cached (TTL 10s), so calling it on
   * every poll of the bar does not cost a scan.
   *
   * Absent in a reduced context: whoever uses it must fall back to 0, not make a
   * number up.
   */
  externalSessionsCount?: () => number;
  /** Of those, how many are working right now. Same cache, zero cost. */
  externalSessionsWorking?: () => number;
  /**
   * The `/ws/browser/:contextId` registry, counted: how many contextIds it
   * holds and how many sockets across all of them.
   *
   * `wsClients` was already on `/api/system/status`; the browser registry was
   * not, and it is the one that can grow without anybody watching - it is a
   * Map of Sets keyed by contextId, so a key whose Set empties without being
   * deleted is invisible from every other surface. Two numbers instead of one
   * because they fail differently: sockets stuck means a close handler did not
   * run, keys stuck means the empty-Set delete did not.
   *
   * Grafted in `server.ts`, where the registry lives. Absent in a reduced
   * context (the tests): whoever reads falls back to 0.
   */
  browserWsCounts?: () => { contexts: number; sockets: number };
  relayConfig?: () => { baseUrl: string | null; installationId: string; relayId: string };
  /** The relay is connected RIGHT NOW. Different from "configured": it tells
   *  whoever creates a link whether that link will work immediately or only
   *  when the network comes back. */
  relayConnected?: () => boolean;
  /** WHAT IS GRANTED on this installation - the single door,
   *  `scripts/lib/licenza.ts`. Optional because a reduced context (the tests)
   *  does not graft it in: whoever reads falls back to the free plan, which is
   *  the right direction to be missing in. */
  licenza?: () => ServizioLicenza;
  /** Closes all of a device's sockets. A socket's identity is stamped at
   *  upgrade and never re-read, so without this a revocation held over HTTP and
   *  not over the already-open wire. Returns how many it closed. */
  closeDeviceSockets: (deviceId: string) => number;
  /** Grafts in the filter that decides what can reach a GUEST. It lives in
   *  `server.ts` because the grants DB is needed; `utils.ts` stays free of that
   *  dependency. */
  setGuestBroadcastFilter: (f: GuestBroadcastFilter | null) => void;
  /**
   * The peer address of a request. Assigned in `server.ts` AFTER `Bun.serve`,  allow-italian: `Bun.serve` is an API name, not Italian prose
   * because `requestIP` lives on the server instance and the context is born
   * before it. The routes that have to tell loopback from remote (the identity
   * axis, `lib/device-auth.ts`) go through here instead of receiving the whole
   * server.
   */
  requestIp?: (req: Request) => string | null;
  /**
   * The identity already resolved for THIS request: the gate computes it on
   * every call anyway, and recomputing it in the routes would mean two queries
   * and two possible truths. Populated in `server.ts` right after the gate.
   *
   * `null` = no identity resolved (exempt path, or kill switch). The routes that
   * filter by role must treat it as "owner": it is the same meaning loopback
   * has, and it is the previous behaviour.
   */
  requestIdentity?: (req: Request) => {
    role: 'owner' | 'guest';
    deviceId: string | null;
    /** Present only for the immutable node-execution credential scope. */
    delegatedAuthorizationId?: string;
    delegatedCapabilityId?: string;
  } | null;
  /**
   * Writes a person's ok on a card in review and starts its land. Bound by the board routes when
   * they are built; the chat's tool-response route calls it for a person's answer that approves
   * named cards (lib/chat-card-approval.ts). Absent when no board routes run.
   */
  approveCardAsPerson?: ApproveCardAsPerson;
  /** The scheduled jobs a person's answer may switch on (SCHED-16). Bound by the scheduled-jobs router. */
  chatJobs?: ChatJobs;
  /**
   * Whether each named card can be approved from a chat: the panel reads it to show the cards under
   * the option before the click (card be52a064). Bound with `approveCardAsPerson`, same check.
   */
  approvableCards?: ApprovableCardsFor;
  broadcastToAll: (message: OutboundMessage) => void;
  /**
   * The three frames that carry a whole `projects` row. They do NOT go through
   * `broadcastToAll`: that payload is one and the same for every socket, and
   * these carry name and path - that is, exactly what `GET /api/projects`
   * filters by organisation and incognito. Here the row goes out only to whoever
   * `vedeProgetto` says, and everyone else gets the retraction
   * (`project:deleted`, the id alone). A real `project:deleted` stays on
   * `broadcastToAll`: it already carries only the id.
   */
  broadcastProject: (type: import("./lib/project-visibility").TipoFrameProgetto, project: Project) => void;
  /**
   * A frame that names a project (its path) and has no row to retract, such
   * as `project:icon`: it goes only to the sockets that see the project
   * (`vedeProgetto`), and the others get nothing.
   */
  broadcastToProjectViewers: (message: OutboundMessage, project: import("./lib/project-visibility").ProgettoVisibilita) => void;
  broadcastToTopic: (topicId: string, message: OutboundMessage, exclude?: ServerWebSocket<WSData>) => void;
  broadcastToTopicSubscribers: (topicId: string, message: OutboundMessage, exclude?: ServerWebSocket<WSData>) => void;
  loadTopics: (filter?: TopicsFilter) => TopicsData;
  /** How many topics there are, archived included, without building any. */
  countTopics: () => number;
  /** The ids of the topics bound to one project folder, on `idx_topics_project_path`. */
  topicIdsInProject: (projectPath: string) => string[];
  saveTopics: (data: TopicsData) => void;
  /**
   * Upsert a single topic without touching others. Prefer this over
   * `saveTopics(allTopics)` when you only need to mutate one topic — the
   * "save-all" path diffs against a stale in-memory snapshot and silently
   * deletes any topic missing from it (lost-update race).
   */
  saveSingleTopic: (topic: Topic) => void;
  /** Constant-time topic lookup by id. Returns null if missing. */
  getTopicById: (id: string) => Topic | null;
  /** Constant-time topic lookup by sessionKey (UNIQUE column). */
  getTopicBySessionKey: (sessionKey: string) => Topic | null;
  /** Writes ONLY `topics.browser_state` (migration 075). `null` clears. See utils.ts. */
  setTopicBrowserState: (topicId: string, state: Topic['browserState'] | null) => void;
  /**
   * Writes ONLY `topics.updated_at` and re-reads the row. To be used for the
   * activity bump at the end of a turn: a `saveSingleTopic` with the object read
   * at the start of the turn would roll back every column changed in the
   * meantime. See utils.ts.
   */
  touchTopicActivity: (topicId: string, updatedAt: string) => Topic | null;
  loadUnread: () => UnreadData;
  /** Rewrites the WHOLE table and deletes the rows missing from `data`: boot cleanup only. */
  saveUnread: (data: UnreadData) => void;
  /** +1 on one topic's unread (creating the row at 1), returns the new count. */
  bumpUnread: (topicId: string) => number;
  /** Upserts only the given rows. */
  saveUnreadEntries: (entries: UnreadData) => void;
  loadLocalMessages: (sessionKey: string, opts?: ThreadLoadOpts) => StoredMessage[];
  /** The active thread of a session WITHOUT the text: id, role, partial/context-envelope flags and the branch annotations of each message. */
  loadThreadSkeleton: (sessionKey: string, opts?: { forPrompts?: boolean }) => ThreadSkeletonNode[];
  /** The lean rows (no `blocks`/`tool_calls`) of the given messages, in the given order, with their branch annotations. */
  loadThreadRows: (nodes: ReadonlyArray<{ id: string; siblingCount?: number; activeBranchIndex?: number }>) => StoredMessage[];
  /** The last `limit` messages of the active thread after dropping `offset`, loaded lean (no bodies), plus the thread `total`. */
  loadThreadWindow: (sessionKey: string, limit: number, offset: number) => { messages: StoredMessage[]; total: number };
  /** Fills `blocks`/`tool_calls` back into messages loaded lean. `withToolOutputs`: see ThreadLoadOpts. */
  hydrateMessageBodies: (msgs: StoredMessage[], opts?: Pick<ThreadLoadOpts, "withToolOutputs">) => StoredMessage[];
  /** One read for all of `msgs`, then decodes one message per call (see utils.ts). */
  messageBodyHydrator: (msgs: StoredMessage[], opts?: Pick<ThreadLoadOpts, "withToolOutputs">) => (m: StoredMessage) => StoredMessage;
  /** Rows of the WHOLE session (dead branches included) - what a deletion
   *  actually hits. */
  countMessagesBySession: (sessionKey: string) => number;
  saveLocalMessages: (sessionKey: string, msgs: StoredMessage[]) => void;
  appendLocalMessage: (
    sessionKey: string,
    role: "user" | "assistant",
    content: string,
    autore?: { authorPersonId?: string | null; authorDeviceId?: string | null },
    /** Blocks written on the row (the goal continuation's `goal-nudge`, the turn-end hook's `hook-nudge`, …). */
    blocks?: ContentBlock[],
    /** The send's key, on the person's row a send stored (unique per session). */
    clientMessageId?: string,
  ) => StoredMessage;
  /** Append pre-formed messages (id/parentId/toolCalls fixed by the caller) to
   *  the tail — the incremental-import complement to `saveLocalMessages`. */
  appendImportedMessages: (sessionKey: string, msgs: StoredMessage[]) => void;
  createPartialMessage: (sessionKey: string, role: "user" | "assistant") => StoredMessage;
  reuseOrCreatePartialForReattach: (sessionKey: string) => ReattachedPartial;
  /** A spontaneous turn picks up the «no answer» headstone before it, when
   *  there is one: see `lib/empty-turn-headstone.ts`. */
  reuseHeadstoneOrCreate: (sessionKey: string) => StoredMessage;
  /** `opts.rowId` writes that row of the session instead of the last one. */
  updateLastMessage: (sessionKey: string, updates: Partial<StoredMessage>, opts?: { rowId?: string }) => StoredMessage | null;
  appendToLastMessage: (sessionKey: string, contentDelta: string, thinkingDelta?: string) => StoredMessage | null;
  finalizeLastMessage: (sessionKey: string) => StoredMessage | null;
  addToolCallToLastMessage: (sessionKey: string, toolCall: ToolCall, opts?: { mirroredInBlocks?: boolean; rowId?: string }) => StoredMessage | null;
  updateToolCallResult: (sessionKey: string, toolCallId: string, result: string, error?: string, extra?: Partial<ToolCall>, opts?: { mirroredInBlocks?: boolean; rowId?: string }) => StoredMessage | null;
  /**
   * Patch arbitrary fields on a single ToolCall of the last assistant
   * message. Used by the user-input flow (status='waiting_for_input',
   * userInputSchema in; userResponse out) so the on-disk row reflects
   * non-terminal state — a client reloading mid-pause re-renders the
   * form instead of an open spinner.
   */
  updateToolCallFields: (sessionKey: string, toolCallId: string, patch: Partial<ToolCall>, opts?: { rowId?: string }) => StoredMessage | null;
  /**
   * `survivesRestart`: does this turn withstand a server restart? The caller
   * knows, holding the resolved provider - see `ActiveStream`. The `false`
   * default is cautious on purpose: whoever does not declare counts as "does not
   * survive", and being wrong that way costs a slower restart instead of
   * somebody's work.
   */
  startStream: (sessionKey: string, messageId: string, abortController?: AbortController, survivesRestart?: boolean, brokerKeeps?: boolean) => void;
  updateStreamActivity: (sessionKey: string, isThinking?: boolean) => void;
  updateStreamContent: (sessionKey: string, content: string, thinking: string) => void;
  getStreamContent: (sessionKey: string) => { content: string; thinking: string; messageId: string } | null;
  /** `rowId`: end only the turn of that row, never another one on top of it. */
  endStream: (sessionKey: string, opts?: { keepAwaiting?: readonly string[]; closedBecause?: string; rowId?: string; cancelQuestions?: boolean }) => ToolCall[];
  isStreaming: (sessionKey: string) => ActiveStream | undefined;
  readJSON: (req: Request) => Promise<any>;
  json: (data: any, status?: number) => Response;
  matchRoute: (pathname: string, pattern: string) => Record<string, string> | null;
  errorResponse: (status: number, message: string, options?: ErrorResponseOptions) => Response;
  slugify: (name: string) => string;
  resolveSafePath: (inputPath: string, allowedBases?: string[]) => string | null;
  resolveProjectPath: (inputPath: string) => string | null;
  /**
   * Resolve the working directory for a topic, honouring `topic.worktreeId`.
   * When the worktree is ready the worktree's `absPath` is returned;
   * otherwise falls back to `resolveProjectPath(topic.projectPath)`.
   * See `server/utils.ts:resolveTopicCwd` for the full precedence rule.
   */
  resolveTopicCwd: (topic: import("./types").Topic | null | undefined) => string | null;
  getMimeType: (filepath: string) => string;
  isPathAllowed: (filepath: string) => boolean;
  /**
   * The SHAPE of an image on disk, or `null` when it cannot be read (unknown
   * format, unreadable file). It serves the preview gate: an image taller than
   * it is wide takes over the card and pushes down the text that card is there
   * to make people read.
   *
   * `null` is not "too tall": whoever cannot measure lets it through, or a probe
   * defect would block good deliveries.
   */
  imageShapeOf?: (filepath: string) => { width: number; height: number; ratio: number; vector?: boolean } | null;
  /**
   * Checks whether a file exists on disk. Separate from `existsSync` so the
   * tests can inject a stub without touching the real filesystem. If absent, the
   * file is assumed to exist (compatibility with test contexts that do not set
   * the field).
   */
  fileExistsSync?: (filepath: string) => boolean;
  findNewMediaFiles: (sinceMs: number) => Promise<string[]>;
  updateLastMessageWithMedia: (sessionKey: string, mediaPaths: string[], opts?: { rowId?: string }) => void;
  atomicWriteJSON: (filepath: string, data: object) => void;
  logRequest: (method: string, path: string, status: number, startTime: number) => void;
  searchTranscripts: (query: string, limit?: number) => any[];
  getMessagesPath: (sessionKey: string) => string;

  // Branching
  getMessageById: (id: string) => StoredMessage | null;
  getMessageSessionKey: (id: string) => string | null;
  createBranchMessage: (
    sessionKey: string,
    parentId: string,
    role: "user" | "assistant",
    content: string,
    autore?: { authorPersonId?: string | null; authorDeviceId?: string | null },
  ) => StoredMessage;
  createBranchPartialMessage: (sessionKey: string, parentId: string) => StoredMessage;
  /** Deletes message + subtree and repairs the branch numbering. */
  deleteMessageSubtree: (sessionKey: string, messageId: string) => boolean;
  /** Discards the just-finalised turn if it produced NOTHING; returns the discarded id. */
  discardIfEmptyTurn: (sessionKey: string, msg: StoredMessage | null) => string | null;
  switchActiveBranch: (sessionKey: string, parentId: string, branchIndex: number) => void;
  getSiblingMessages: (parentId: string) => StoredMessage[];
  loadActiveThread: (sessionKey: string, opts?: ThreadLoadOpts) => StoredMessage[];

  // Constants
  ALLOWED_UPLOAD_MIMES: Set<string>;
}

export type RouteHandler = (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;
