/**
 * The native provider: Topics talking to the model with nothing in between.
 *
 * WHAT CHANGES AGAINST THE OTHERS. `claude-code`, `codex` and the ACP agents are
 * all the same shape — an external process to spawn, a protocol to speak to it,
 * a state to keep aligned. `claude-code.ts` is 3640 lines almost entirely about
 * that trade: process pools, reattaches, broker, heartbeat, store scanning. None
 * of that exists here, because there is no process: a session is an array of
 * messages, and the turn is an HTTP call we drive ourselves.
 *
 * IT DECLARES `history`, and that is the difference that counts in the registry.
 * The CLI providers keep the conversation on their own and ignore
 * `options.history`; this one is STATELESS to the outside just like `claude` and
 * `openai` — every turn resends the history. It keeps it in memory per session,
 * so chats continue without re-reading the DB every round, but if that memory is
 * lost (a restart) the history still arrives from the caller.
 *
 * WHAT IT DOES NOT DO, said here instead of left to be discovered. It does not
 * survive a server restart: an in-flight turn dies with the process hosting it,
 * while `claude-code` in broker mode finds it again. That is the price of being
 * in-process, and it is paid knowingly — reattaching is worth it only when a
 * turn costs a whole process, and here it costs an array.
 */

import { ownedProcesses } from "../../lib/chat-processes";
import { openSteerTarget } from "../../lib/turn-steer";
import { pingPromptCache, runAgentTurn, toProviderUsage, type AgentMessage, type AgentTurnOptions, type RoundRequestOptions } from "./agent-loop";
import { recordTurnUsage } from "../native-usage-registry";
import { CODING_TOOLS, WORKSPACE_FREE_TOOLS } from "./tools";
import { pruneDanglingToolUses } from "./history-repair";
import { personWordsFor, rehydrateHistory } from "./history-rehydrate";
import { DEFAULT_CHARS_PER_TOKEN, compact } from "./compaction";
import type { Calibration } from "./context-window";
import { levelFor } from "./permissions";
import { PRODUCTION_CHECKOUT_ROOT } from "../../lib/live-checkout-branch-guard";
import { ensureIsolatedWorkspace, sessionWorkspace } from "./production-isolation";
import { topicsToolNames, topicsToolSpecs, type TopicsToolContext } from "./topics-tools";
import { ensureMcpFleet, mcpFleetStatus, mcpToolSpecs, closeMcpFleet } from "./mcp-fleet";
import { homedir } from "node:os";
import { readAgents, registryHome, resolveAgentIdForWorkspace } from "../../agents/registry";
import { compactAtTokensFor, readAgentEngineSettings } from "../../lib/agent-engine-settings";
import { turnToolSpecsFor } from "../../agents/tool-filter";
import { readAgentToolsSettings } from "../../lib/agent-tools-settings";
import { hasCredentials, getAccessToken, readCredentialsOffLoop, unsavedCredentialsError } from "../../../scripts/lib/auth/auth";
import { readClaudeSubscription, refreshClaudeSubscription, type ClaudeSubscription } from "../../../scripts/lib/auth/subscription";
import { aiBridgeEnabled, topicsAppBaseUrl } from "../claude-code";
import { providerHold } from "../../lib/provider-hold";
import { getTopicWorkspaceForSession } from "../../lib/agent-workspace";
import type {
  AbortReason,
  AIProvider,
  ChatMessage,
  CompletionResult,
  CompletionOptions,
  ProviderCapability,
  ProviderContextStrategy,
  ProviderDiagnostic,
  StreamHandler,
} from "../types";
import { recordTurnEnd, recordUnlessDeposited } from "../turn-end-registry";
import { languageDirective, languageReminder, resolveClaudeEffort } from "../../lib/topics-agent-prompt";
import { resolveClaudeModel, resolveClaudeMaxTokens } from "../../services/app-settings";
import {
  isEligibleGlobalOrchestratorSession,
  isGlobalOrchestratorSession,
} from "../../services/global-orchestrator-session";
import { clampMaxTokens } from "../../lib/native-parity";
import { defaultLifecycleHooks } from "../../services/lifecycle-hooks";
import { cancelled, stopCauseFromSignal, type StopCause, type TurnEndInfo } from "../stop-reason";
import { nativeModelId } from "../../../shared/task-coding-models";
import { apiCallCostUsd } from "../../../scripts/lib/usage/pricing";
import { nativeSubagentToolPolicy, toolAllowedByPolicy } from "../../lib/subagent-tool-policy";
import { topicsHome } from "../../../scripts/lib/state/daemon-state";
import { issueSessionTokenFile } from "../../../scripts/lib/bridge/session-token";
import {
  nativeDetachedEnabled,
  nativeTurnsInServer,
  runDetachedTurn,
  reattachDetachedTurn,
  resyncDetachedTurn,
  abortDetachedTurn,
  steerDetachedTurn,
  detachAll,
  liveDetachedSessions,
  brokerIdFor,
  detachedTurnEnd,
  openRowSince,
  awaitStrayTurn,
  type DetachedTurnResult,
  type ReattachOutcome,
} from "./detached-turn";
import type { TurnSpec } from "./turn-spec";
import { TurnHostStartError } from "./turn-host-binary";
import { hostGuards } from "./host-guards";
import { pingFromHost, runHostedCompletion } from "./hosted-calls";
import { deadStoreIsOpenRowsTurn } from "../../lib/boot-native-turns";
import { deliverStrayAnswer, finalTextOfHistory } from "../../lib/stray-turn-answer";
import type { RoundUsage } from "./turn-journal";
import { getAiBridgeClient } from "../../../scripts/lib/bridge/ai-bridge-client";
import { createDelegationTracker, delegationPolicy } from "../../lib/delegation-policy";
import { quietSkip } from "../../../scripts/lib/db/quiet-mode";
import { CLAUDE_NEWEST } from "../../../shared/claude-model-id";
import { cachedLiveModels, declaredWindows, liveModelIds, nativeCatalog, newestClaudeId, servedModelId } from "./model-catalog";

/**
 * The model we start from when nobody asks for one.
 *
 * Same tier as before (sonnet, not opus: this is the default, not the choice),
 * but of the current generation. It was stuck at `claude-sonnet-4-6`, and since
 * the guard in `routes/chat.ts` dropped every override to the 5 family, this
 * value was not the default: it was EVERYONE's model.
 */
export const DEFAULT_MODEL: string = CLAUDE_NEWEST.sonnet;

/**
 * DA QUANTO FERMA UNA SESSIONE PUÒ ESSERE SFRATTATA DALLA MEMORIA.
 *
 * `sessions` non veniva svuotata mai: solo `resetSession` e `stop()` toglievano
 * qualcosa, quindi OGNI topic che aveva avuto un turno teneva la sua
 * conversazione intera nel processo finché il server non ripartiva. Con 127
 * topic nati in un giorno sul runtime nativo è crescita senza fondo.
 *
 * LA PROVA È IL CODICE, NON UNA LETTURA DI RSS — e vale la pena dirlo perché la
 * prima stesura di questo commento affermava il contrario. Su una finestra di 40
 * secondi il server sembrava tenere 2.220 MB senza scendere quando un agente
 * finiva; su una finestra di dieci minuti lo stesso processo oscilla fra 284 MB
 * e 2 GB seguendo il carico, e quel 2.220 era un picco, non un trattenimento.
 * Due campioni non sono una tendenza. Ciò che regge è la lettura del codice:
 * non esisteva NESSUNA strada che togliesse una sessione ferma, quindi la
 * crescita è senza fondo per costruzione, che il picco di ieri fosse quello o un
 * altro.
 *
 * Sfrattare è sicuro PER COSTRUZIONE, e non è un compromesso:
 *
 *  · `sessionFor` ricostruisce la storia dal DB (`rehydrateHistory`) quando la
 *    sessione non c'è. È la stessa strada che si percorre a ogni riavvio del
 *    server, cioè decine di volte al giorno su questa macchina.
 *  · il modello arriva con OGNI turno (`routes/chat.ts` mette `sendOptions.model`
 *    dall'override della topic), quindi non si perde.
 *  · la radice si ri-deriva da `getTopicWorkspaceForSession`.
 *  · `ownsSession` dirà «non è mia», e `resolveTurnAlive` risponde `null` invece
 *    di `false`: «non lo so» al posto di «è morto», che è la risposta più
 *    prudente delle due (vedi il commento di `resolveTurnAlive`).
 *
 * Una sessione con un TURNO VIVO non si sfratta mai: la guardia è l'`abort`,
 * che esiste per la durata del turno e sparisce alla fine.
 */
// 60 minutes, as long as the API cache (`CACHE_LIFETIME_MS`). At 15 the
// session was evicted while its cache was still alive: the next turn rebuilt
// the history from the database, which is not identical to what was sent (no
// inline preamble, reshaped blocks), and wrote the whole conversation again.
// Measured on 03/11: turns 15-60 minutes after the previous one read only the
// 25,811 tokens of prompt and tools and wrote 40k-110k tokens each.
const SESSION_TTL_MS = Math.max(1, Number(process.env.TOPICS_NATIVE_SESSION_TTL_MIN) || 60) * 60_000;
/**
 * How long the keepalive keeps an idle session warm: its first 15 minutes, as
 * before. It no longer follows the session's life: with the 1h cache, a ping
 * every 4 minutes for a whole hour would re-read the whole prefix 15 times.
 */
const KEEP_ALIVE_FOR_MS = 15 * 60_000;
/** Ogni quanto si passa a guardare. Non serve precisione: serve che accada. */
const SESSION_SWEEP_MS = 60_000;

/**
 * Questa sessione si può togliere dalla memoria?
 *
 * Pura e esportata apposta: la regola dello sfratto è la cosa che deve essere
 * MISURATA, non il timer che la chiama. Due condizioni, ed entrambe contano —
 * un turno vivo non si tocca mai, e «ferma» vuol dire ferma da più del tetto.
 */
/** What `/compact` did on the native engine (CMDUI-06). */
export type CompactNowResult =
  | { compacted: true; before: number; after: number }
  | { compacted: false; reason: "busy" }
  | { compacted: false; before: number; reason: "nothing" };

/**
 * `/compact` ON THE NATIVE ENGINE: the compaction it does by itself near the
 * ceiling (`compactIfNeeded`), asked for NOW and below the threshold.
 *
 * It needs no `StreamHandler` (there is no turn to hang one on) and RETURNS
 * the tokens before and after, which the route turns into the same divider
 * the automatic one draws. In place, like the automatic one: the history is
 * the session's memory. Refused while a turn runs: that turn holds the same
 * array, and compacting under it would mix two versions of one conversation.
 */
export function compactSessionNow(session: Pick<NativeSession, "history" | "calibration" | "abort">): CompactNowResult {
  if (session.abort) return { compacted: false, reason: "busy" };
  const c = compact(session.history, { charsPerToken: session.calibration.charsPerToken });
  if (c.after >= c.before) return { compacted: false, before: c.before, reason: "nothing" };
  session.history.length = 0;
  session.history.push(...c.messages);
  return { compacted: true, before: c.before, after: c.after };
}

/**
 * How many times each session has been built in this process, by session key.
 *
 * Module-level so a provider instance that replaces another keeps counting.
 * Never pruned: one small number per chat the process has served, and
 * forgetting a key would hand the next rebuild an epoch the dedup already saw.
 */
const contextEpochs = new Map<string, number>();

export function sessionIsEvictable(
  s: { abort?: unknown; lastUsedAt: number },
  now: number,
  ttlMs: number = SESSION_TTL_MS,
): boolean {
  if (s.abort) return false;
  return now - s.lastUsedAt > ttlMs;
}



/**
 * Cosa si dice all'agente quando la topic non ha un progetto.
 *
 * Serve perché senza tool il modello non sa PERCHÉ non li ha: proverebbe a
 * descrivere comandi da eseguire a mano, o peggio affermerebbe di aver fatto
 * cose. Dirglielo lo rende utile lo stesso — risponde, spiega, ma non finge.
 */
const NO_WORKSPACE_NOTE =
  "Questa conversazione non ha un progetto collegato, quindi non hai strumenti per leggere o " +
  "modificare file. Puoi comunque leggere una pagina web e tenere la lista di cose da fare. " +
  "Per il resto rispondi a voce; se serve lavorare su un progetto, di' all'utente di " +
  "collegarne uno alla conversazione.";

/**
 * A native turn's system prompt, on top of Claude Code's identity.
 *
 * THE LANGUAGE LIVES HERE, not only in the message's `<context>`. The route
 * never passes `systemPrompt` to this runtime: the directive only rode inline
 * in the user turn, where dedup drops it from later turns (its scope is the
 * CLI session id, which a native chat never renews) and the history rebuilt
 * from the DB after a restart does not hold it. On 04/10 topic:d740f8ae, moved
 * to native by MSEL-06, answered an Italian chat in English even after the
 * directive fix: the model followed Topics' English notices. In the system
 * prompt the line is there on every round, and it stays in the cached prefix.
 *
 * Re-read on every turn, like effort and model: a language change applies
 * from the next message.
 *
 * THE WORKING RULES: a chat with a project runs commands on real files, and the
 * prompt said nothing about how. In the 22/12 pilot a first command opened a
 * database before anyone had looked at it and the engine lost the file
 * (bench/terminal-bench/README.md).
 */
const WORKING_RULES = [
  "How to work with files and commands:",
  "- Look at what a command will delete or overwrite before running it. A program that opens a file can rewrite it, even to only read it: when you could not recreate the file, inspect its bytes or work on a copy first.",
  "- When a result can be checked by running something, check it before you state it, installing what is missing if the machine allows it.",
  "- Report outcomes as they are: a failed step or a skipped check is said, with its output.",
].join("\n");

export function nativeSystemPrompt(args: {
  base?: string;
  /** The chat has a project: no note about missing tools. */
  workspace: boolean;
  /** The coordinator: project-less by design, the note would lie. */
  globalOrchestrator: boolean;
  language?: string;
  /** The chat can open sub-agents: it gets the delegation policy. */
  delegate?: boolean;
}): string {
  const note = args.workspace || args.globalOrchestrator ? undefined : NO_WORKSPACE_NOTE;
  const policy = args.delegate && args.workspace && !args.globalOrchestrator ? delegationPolicy() : undefined;
  const rules = args.workspace && !args.globalOrchestrator ? WORKING_RULES : undefined;
  return [args.base, note, rules, policy, args.language ?? languageDirective()].filter(Boolean).join("\n\n");
}

interface NativeSession {
  history: AgentMessage[];
  /** This session's turn runs in its own process (`detached-turn.ts`). */
  detached?: boolean;
  /** `null` = questa topic non ha un progetto: niente tool di file. */
  workspace: string | null;
  /**
   * Il turno in volo. La RAGIONE di un eventuale annullamento non sta qui
   * accanto: viaggia dentro il segnale (`abort(reason)` → `signal.reason`),
   * che è il posto che la piattaforma prevede. Un campo parallelo sarebbe una
   * seconda verità da tenere allineata a mano, cioè un posto in cui le due
   * possono divergere — ed è da una divergenza così che nasce tutto questo.
   */
  abort?: AbortController;
  /**
   * The promise of the turn that owns `abort`, so a second `sendChat` on this
   * session can WAIT for it instead of racing it. `abort` and `turn` are set
   * together and cleared together, by the turn that set them and only by it:
   * see `driveTurn`'s `finally`.
   */
  turn?: Promise<{ runId?: string }>;
  model?: string;
  /**
   * The shared context of the last turn that brought one. Kept so that a send
   * without it (`/compact` from the context ceiling) keeps the same prefix.
   */
  stableContext?: string;
  /** Quando questa sessione è stata toccata l'ultima volta. Serve allo sfratto. */
  lastUsedAt: number;
  /** Measured chars-per-token. On the SESSION and not on the turn: the turn
   * that dies of a full context dies on its FIRST round, measuring nothing. */
  calibration: Calibration;
  /** Inline tool calls since the last delegation, across turns (`lib/delegation-policy.ts`). */
  delegation?: ReturnType<typeof createDelegationTracker>;
  /** The next prompt-cache keep-alive, while the session waits for the person (see `KEEP_ALIVE_EVERY_MS`). */
  keepAlive?: ReturnType<typeof setTimeout>;
  /** Which keep-alive chain is the live one: a tick from an older chain stops. */
  keepAliveChain?: number;
}

/**
 * How often a waiting session re-reads its prefix through the prompt cache.
 *
 * The native loop's breakpoints now use a 1h TTL (see `prompt-cache.ts`), so
 * a keepalive is rarely needed. It remains as a safety net for the 5m window
 * that a read opens when it lands right before the 1h expires. 4 minutes
 * fires well inside that window even for turns that take up to ~1 minute.
 *
 * History: 18-24/10 — 10 of 51 turns started 5-15 min after the previous one
 * and rewrote 280k-416k tokens each (3.31M total) at 1.25x input price.
 */
const KEEP_ALIVE_EVERY_MS = 240_000;

/**
 * The prompt cache's life, counted from the START of the request that last
 * read or wrote it (Anthropic's prompt-caching docs), not from the end of
 * its answer. Matches the 1h TTL set in prompt-cache.ts.
 */
const CACHE_LIFETIME_MS = 3_600_000;

/** Ends a session's keep-alive chain: its timer, and any tick still in flight. */
function endKeepAlive(session: NativeSession): void {
  clearTimeout(session.keepAlive);
  session.keepAlive = undefined;
  session.keepAliveChain = (session.keepAliveChain ?? 0) + 1;
}

/**
 * The conversation a turn's `end` carries, or null when it carries none: a
 * host whose spec had no history throws on it and writes an `end` without one
 * (JSON drops an undefined field). Taking that for the session's history
 * erased it, and the next `.at()` or spread on it threw.
 */
function endHistory(end: { history?: unknown }): AgentMessage[] | null {
  return Array.isArray(end.history) ? end.history as AgentMessage[] : null;
}

/**
 * Whether a ping can follow this history: it puts the cache mark on the last
 * message and a user line after it, so the last message must be an answer
 * ending with text. A refusal (no content), a tool call cut by max_tokens or
 * a closing thinking block (the API refuses a mark on it) are not.
 */
function endsWithAnswer(history: AgentMessage[]): boolean {
  const last = history.at(-1);
  if (!last || last.role !== "assistant") return false;
  if (typeof last.content === "string") return last.content.length > 0;
  return last.content.at(-1)?.type === "text";
}

/** `TOPICS_CACHE_KEEPALIVE=off` turns the pings off: the lever to compare with and without. */
function keepAliveEnabled(): boolean {
  return process.env.TOPICS_CACHE_KEEPALIVE !== "off";
}

export interface NativeProviderConfig {
  type: "native";
  /** Radice usata quando una sessione non ha un progetto suo. */
  defaultWorkspace?: string;
  model?: string;
}

export class NativeProvider implements AIProvider {
  readonly name = "topics";
  readonly capabilities = new Set<ProviderCapability>([
    "streaming",
    "coding-tasks",
    "tools",
    "thinking",
    "sessions",
    "abort",
    // Announcing a tool and running it are two distinct moments here, and the
    // loop says so (`onToolExecStart`): the call is executed only after the
    // round has closed, so between the two there is a window in which nothing
    // is running. See `toolsSuspendSoftTimer`.
    "tool-phases",
    // Stateless verso l'esterno: vedi l'intestazione.
    "history",
  ]);
  /**
   * La storia la teniamo NOI, quindi i blocchi di sistema vanno inlinati nel
   * turno come per le CLI: `inline-system` è la strategia giusta.
   */
  readonly contextStrategy: ProviderContextStrategy = "inline-system";

  private readonly config: NativeProviderConfig;
  private sessions = new Map<string, NativeSession>();
  private stopped = false;

  constructor(config: NativeProviderConfig) {
    this.config = config;
  }

  /**
   * «Possiamo servire una chat?» — cioè: c'è una credenziale su questa
   * macchina. Non si verifica che sia VALIDA: richiederebbe una chiamata di
   * rete a ogni domanda (il registro la fa spesso), e un token scaduto si
   * rinnova da solo al primo turno. Un file assente invece è definitivo.
   */
  get connected(): boolean {
    return !this.stopped && hasCredentials();
  }

  /** Il passaggio periodico dello sfratto. `unref` così non tiene su il processo. */
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Sessions whose turn runs detached and that this server is following. */
  private readonly detachedLive = new Set<string>();
  /**
   * Sessions waiting for a turn nobody followed to end (`adoptStrayTurn`),
   * with the Stop pressed meanwhile: it ends that turn AND the one waiting.
   */
  private readonly strayWaits = new Map<string, { stopped?: AbortReason }>();

  start(): void {
    this.stopped = false;
    // THE FLEET WARMS UP AT BOOT, not on the first message. Mounting is awaited
    // before a turn builds its tool list, and a server that takes ten seconds to
    // answer the handshake would spend those ten seconds inside somebody's first
    // question. Started here it is almost always ready by then, and nothing waits
    // on it: a mount that fails leaves an empty fleet, not a broken start.
    // Quiet mode does not warm it: mounting spawns MCP servers that reach their own services.
    if (!quietSkip("MCP fleet warm-up")) void ensureMcpFleet();
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      try { this.sweepIdleSessions(); } catch { /* meglio non sfrattare che rompere un turno */ }
    }, SESSION_SWEEP_MS);
    // Un timer che tiene vivo il processo trasformerebbe uno spegnimento pulito
    // in un'attesa di un minuto.
    (this.sweepTimer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    // A DETACHED TURN IS NOT OURS TO END. It runs in its own process under the
    // AI broker: the server going away only stops listening, and the next
    // server finds it again (`reattach`). Aborting it here is exactly what made
    // every restart cut the turn in flight.
    if (this.detachedLive.size > 0) {
      detachAll(this.detachedLive);
      this.detachedLive.clear();
    }
    for (const s of this.sessions.values()) {
      if (s.detached) continue;
      // LA RAGIONE VIAGGIA DENTRO IL SEGNALE, anche qui.
      //
      // Un turno nativo vive DENTRO questo processo: quando il server si
      // spegne non resta nessun figlio nel broker da riadottare, quindi
      // questo `abort()` è la fine definitiva di quel turno, non una pausa.
      // Senza la causa, `sendChat` scriveva `cancelled/user` e a valle tutto
      // — registro della fine, `activity_log`, il cartello in chat — dava la
      // colpa a un utente che non aveva toccato niente. Misurato il 20/08 su
      // topic:9f9e9629: risposta troncata a metà frase, zero spiegazioni.
      try { s.abort?.abort("server-shutdown" satisfies StopCause); } catch { /* già finito */ }
    }
    this.sessions.clear();
    // The stdio MCP servers are OUR child processes: leaving them behind on
    // shutdown is how a machine collects orphans nobody can trace back.
    closeMcpFleet();
  }

  /**
   * Il contesto per i mestieri di Topics, o `null` se questa sessione non ne
   * ha diritto.
   *
   * Il PROFILO segue la stessa regola delle CLI (`writeMcpConfigForSession`):
   * un agente dispacciato con `mcp_policy = 'bridge-only'` prende il set
   * ridotto, perche' gli schemi dei tool viaggiano nel contesto di OGNI
   * chiamata e per un agente che lavora un task solo sono una tassa in token.
   * Regola duplicata? No: la stessa domanda, la stessa risposta, presa dalla
   * stessa colonna. Riscriverla diversamente sarebbe il modo di farle divergere.
   */
  /**
   * L'effort scelto su QUESTA topic, o null. Stessa colonna che legge il
   * terminale (`routes/terminal.ts`), presa dalla session_key invece che
   * dall'id: qui l'id della topic non passa mai.
   */
  private topicEffort(sessionKey: string): string | null {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the database module is loaded at the first call, not when the provider registers
      const { getDatabase } = require("../../../scripts/lib/db/db");
      const row = getDatabase()
        .prepare("SELECT effort FROM topics WHERE session_key = ? LIMIT 1")
        .get(sessionKey) as { effort?: string | null } | undefined;
      return row?.effort ?? null;
    } catch {
      return null;
    }
  }

  private topicsContext(sessionKey: string): TopicsToolContext | null {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the database module is loaded at the first call, not when the provider registers
      const { getDatabase } = require("../../../scripts/lib/db/db");
      const db = getDatabase();
      const row = db
        .prepare("SELECT mcp_policy FROM topics WHERE session_key = ? LIMIT 1")
        .get(sessionKey) as { mcp_policy?: string | null } | undefined;
      // Nessuna riga = nessuna topic: e' il caso di `complete` e dei test, dove
      // i mestieri di Topics non c'entrano niente.
      if (!row) return null;
      const rawGlobalOrchestrator = isGlobalOrchestratorSession(db, sessionKey);
      const eligibleGlobalOrchestrator = rawGlobalOrchestrator
        && isEligibleGlobalOrchestratorSession(db, sessionKey);
      // A mapped-but-corrupt coordinator is never an ordinary dispatch chat.
      // The HTTP front door rejects it too, but this closes direct provider
      // entry points before a mutable mcp_policy can grant local board tools.
      if (rawGlobalOrchestrator && !eligibleGlobalOrchestrator) return null;
      // The in-process tools sign the session routes like a bridge does, with
      // this session's token (`lib/session-token.ts`).
      issueSessionTokenFile(topicsHome(), sessionKey);
      return {
        baseUrl: topicsAppBaseUrl(),
        sessionKey,
        // In-process, so the server's own home: its daemon token opens the
        // gated routes.
        topicsHome: topicsHome(),
        // The mapping, not mcp_policy, owns the global coordinator role.
        // mcp_policy remains an ordinary session's fleet-scoping preference.
        profile: eligibleGlobalOrchestrator
          ? "global-orchestrator"
          : row.mcp_policy === "bridge-only" ? "dispatch" : undefined,
      };
    } catch {
      // Senza database si resta un agente che sa programmare e basta: meglio
      // meno strumenti che un turno che non parte.
      return null;
    }
  }

  /**
   * The provider boundary repeats the raw-registry fence from HTTP routes.
   * The coordinator is Codex-only, so neither a healthy nor a damaged
   * registry-mapped Topic may become a native run by bypassing `/api/chat`.
   */
  private hasGlobalCoordinatorRole(sessionKey: string): boolean {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the database module is loaded at the first call, not when the provider registers
      const { getDatabase } = require("../../../scripts/lib/db/db");
      const db = getDatabase();
      return isGlobalOrchestratorSession(db, sessionKey);
    } catch {
      // No DB means no durable role can be established; retain the normal
      // provider behavior for standalone completions and unit tests.
      return false;
    }
  }

  /** Vedi `resolveTurnAlive`: si parla solo per le proprie sessioni. */
  ownsSession(sessionKey: string): boolean {
    return this.sessions.has(sessionKey) || this.detachedLive.has(sessionKey);
  }

  /**
   * Un turno in volo su questa sessione?
   *
   * Qui «vivo» non è un processo ma una richiesta HTTP aperta: l'AbortController
   * esiste per la durata del turno e sparisce alla fine. È la risposta onesta
   * alla domanda che il dispatcher fa davvero — «sta ancora lavorando?».
   */
  isTurnProcessAlive(sessionKey: string): boolean {
    return Boolean(this.sessions.get(sessionKey)?.abort) || this.detachedLive.has(sessionKey);
  }

  /**
   * What the watchdogs ask before they extend a silent turn: re-attach, resend
   * a turn its host never got, or close it with the reason (`detached-turn.ts`).
   */
  async resyncStream(sessionKey: string): Promise<boolean> {
    return resyncDetachedTurn(sessionKey);
  }

  /**
   * Toglie dalla memoria le sessioni ferme da più di {@link SESSION_TTL_MS}.
   * Mai quelle con un turno in volo. Vedi il commento della costante per il
   * perché è sicuro.
   */
  private sweepIdleSessions(): number {
    const ora = Date.now();
    let tolte = 0;
    for (const [k, s] of this.sessions) {
      if (!sessionIsEvictable(s, ora)) continue;
      this.sessions.delete(k);
      tolte++;
    }
    return tolte;
  }

  /** See `AIProvider.contextEpoch`. Touching the session closes the gap in which a sweep could evict it after the route composed the turn. */
  contextEpoch(sessionKey: string): number {
    const built = contextEpochs.get(sessionKey) ?? 0;
    const live = this.sessions.get(sessionKey);
    if (!live) return built + 1;
    live.lastUsedAt = Date.now();
    return built;
  }

  /**
   * The folder a session's tools work in, as the topic says NOW: its ready
   * worktree, else its project, else the configured root. Never the
   * production checkout: its own checkout instead, which `sendChat` makes
   * before every turn (production-isolation.ts).
   */
  private resolveWorkspace(sessionKey: string): string | null {
    const bound = getTopicWorkspaceForSession(sessionKey) || this.config.defaultWorkspace || null;
    return sessionWorkspace(bound, sessionKey, PRODUCTION_CHECKOUT_ROOT);
  }

  /** `messageRows`: how many of the thread's last user rows the message about to be sent is made of (see `sendChat`'s options). */
  private sessionFor(sessionKey: string, messageRows = 1): NativeSession {
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      existing.lastUsedAt = Date.now();
      // THE FOLDER IS READ AGAIN AT EVERY TURN, NOT KEPT FROM THE FIRST ONE.
      // A topic with a ready worktree works in it, and that worktree can go
      // (GC, land, discard) while the session lives in memory for days. Kept,
      // the dead path stayed the cwd of every `bash`: Bun answered
      // "ENOENT ... posix_spawn '/usr/sbin/taskpolicy'", naming the binary and
      // not the folder, while `run_command` (which resolves the topic on every
      // call) kept working from the same chat (18/12, coordinator topic).
      existing.workspace = this.resolveWorkspace(sessionKey);
      return existing;
    }
    contextEpochs.set(sessionKey, (contextEpochs.get(sessionKey) ?? 0) + 1);
    // La radice: il progetto della topic, poi quella dichiarata a config.
    //
    // `process.cwd()` NON è nella catena, ed è una scelta pagata: era il
    // ripiego ovvio, e il ripiego ovvio è la directory da cui è partito il
    // server — cioè il codice di Topics stesso. Un agente aperto su una topic
    // senza progetto si ritrovava a lavorare NEL REPO DELL'APPLICAZIONE
    // credendo di essere altrove: ha cercato il file che gli avevo chiesto con
    // un `find /` (osservato il 2026-08-16), e la volta che lo trova lo
    // modifica pure. Meglio un turno che fallisce con un motivo leggibile.
    const workspace = this.resolveWorkspace(sessionKey);
    // UNA SESSIONE FRESCA NON È UNA CONVERSAZIONE NUOVA.
    //
    // Questa Map muore col processo, e su una macchina con
    // `TOPICS_SERVER_WATCH=1` il processo si riavvia a ogni salvataggio in
    // `server/`. Partire da `history: []` significava che, dopo un riavvio, la
    // stessa chat ricominciava da zero senza dirlo a nessuno: il 2026-08-18 su
    // topic:9fe7a291 l'utente ha chiesto «fammi un report di fine giornata» in
    // una conversazione che conteneva un'analisi da 2.396 caratteri e si è
    // sentito rispondere «Non ho trovato messaggi nel topic "New Chat"». Non era
    // un modello che sbaglia: era un modello a cui non era stato dato niente.
    //
    // La rotta non ce la manda, la storia, e ha ragione lei: `contextStrategy`
    // qui è `inline-system`, cioè «me la ricordo io». Quella promessa vale
    // finché il processo vive; oltre, l'unico posto dove la conversazione è
    // sopravvissuta è il DB. Si va a prenderla lì — una volta sola, quando la
    // sessione nasce, non a ogni turno.
    const fresh: NativeSession = {
      history: rehydrateHistory(sessionKey, messageRows),
      workspace,
      lastUsedAt: Date.now(),
      calibration: { charsPerToken: DEFAULT_CHARS_PER_TOKEN, calibrated: false },
    };
    this.sessions.set(sessionKey, fresh);
    return fresh;
  }

  async sendChat(
    sessionKey: string,
    message: string,
    handler: StreamHandler,
    options?: {
      model?: string; history?: ChatMessage[]; systemPrompt?: string;
      /**
       * How many of the thread's last user rows `message` is made of: 1, or
       * more when the chat route put owed answers in front of the person's
       * words, each as its own row (`lib/answer-relay.ts`). A session rebuilt
       * from the rows leaves all of them out, or the model reads them twice.
       */
      messageRows?: number;
      /**
       * The context of a bare skill invocation (`/recap …`), delivered as a
       * text block of its own BEFORE the message block, so the user's text
       * still starts with the command (see `ProviderPayload.slashContext`).
       */
      slashContext?: string;
      /** Context shared by every chat on the project: it goes in the system prompt (see `ProviderPayload.stableContext`). */
      stableContext?: string;
      /** The turn's name: it rides on every end recorded here, so a late end is never taken for the next turn's. */
      turnId?: string;
      /** The message continues work already started (a resume, a nudge): an agent's compaction ceiling skips this turn. */
      continuation?: boolean;
    },
  ): Promise<{ runId?: string; notSent?: boolean }> {
    if (this.hasGlobalCoordinatorRole(sessionKey)) {
      handler.onError("the global coordinator is Codex-only; reopen it from the Kanban");
      return {};
    }
    // Every turn, not just the first: a checkout removed while the session lives is made again (or the turn fails).
    try {
      await ensureIsolatedWorkspace(getTopicWorkspaceForSession(sessionKey) || this.config.defaultWorkspace || null, sessionKey, PRODUCTION_CHECKOUT_ROOT);
    } catch (err) {
      handler.onError(err instanceof Error ? err.message : String(err));
      return {};
    }
    const session = this.sessionFor(sessionKey, options?.messageRows);
    const adopted = await this.adoptStrayTurn(sessionKey, session);
    if (typeof adopted === "object") {
      handler.onAborted?.({ turnEnd: cancelled(adopted.stopped satisfies StopCause) });
      return { notSent: true };
    }
    await this.supersedeLiveTurn(sessionKey, session);
    // A STOPPED ENGINE STARTS NO TURN. The chat route holds this instance across
    // its own awaits (the `memrecall` run) between opening the stream and calling
    // here, so a `stop()` (engine removed, provider replaced) can land in that
    // gap: it finds no session to abort, and the turn would then run to its end
    // on an instance the registry no longer has. It ends here instead, with the
    // cause `stop()` gives the turns it does reach, as claude-code ends the sends
    // it had queued. No await below this line: the check and the claim are one step.
    if (this.stopped) {
      handler.onAborted?.({ turnEnd: cancelled("server-shutdown" satisfies StopCause) });
      return { notSent: true };
    }

    // La storia del CHIAMANTE vince su quella in memoria: è lui che sa cosa è
    // successo davvero (riavvii, rami, modifiche). La nostra è una comodità,
    // non la verità.
    // Except after adopting a turn nobody followed: its conversation is the
    // newer truth, and the rows have not caught up with it.
    if (adopted !== "adopted" && options?.history && options.history.length > 0) {
      session.history = options.history.map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: typeof m.content === "string" ? m.content : String(m.content ?? ""),
      }));
    }
    // Se in coda c'è già un `user`, il messaggio nuovo ci si FONDE invece di
    // accodarsi. Succede solo in un caso, ed è quello che conta: la storia
    // ricostruita dal DB può finire con una domanda rimasta senza risposta
    // (turno morto a metà, riavvio), e `historyFromPersistedThread` la lascia lì
    // apposta — buttarla via sarebbe perdere proprio ciò che l'utente non ha mai
    // ottenuto. In esercizio normale l'ultimo turno è sempre dell'assistente,
    // quindi questo ramo non scatta. Fondere tiene anche l'alternanza dei ruoli.
    // A rehydrated history can also end with the RESULTS of the last tool
    // calls (the turn died before the model wrote its closing sentence): the
    // new message joins them as a text block, after the results, which is the
    // order the API wants inside a user message.
    //
    // A skill invocation with context arrives as TWO blocks, the context
    // first: the message block stays exactly what the person typed.
    const tail = session.history[session.history.length - 1];
    const slashContext = options?.slashContext;
    if (slashContext) {
      const blocks = [{ type: "text" as const, text: slashContext }, { type: "text" as const, text: message }];
      if (tail && tail.role === "user" && typeof tail.content === "string") {
        tail.content = [{ type: "text", text: tail.content }, ...blocks];
      } else if (tail && tail.role === "user" && Array.isArray(tail.content)) {
        tail.content = [...tail.content, ...blocks];
      } else {
        session.history.push({ role: "user", content: blocks });
      }
    } else if (tail && tail.role === "user" && typeof tail.content === "string") {
      tail.content = `${tail.content}\n\n${message}`;
    } else if (tail && tail.role === "user" && Array.isArray(tail.content)) {
      tail.content = [...tail.content, { type: "text", text: message }];
    } else {
      session.history.push({ role: "user", content: message });
    }
    // ── LA STORIA SI RIPARA PRIMA DI PARTIRE, NON SI SPERA CHE SIA SANA ──────
    //
    // Un turno morto a meta' (processo riavviato, rete caduta, stop) lascia in
    // memoria un `assistant` che chiede dei tool e nessuno che risponde. Quella
    // storia veniva rimandata IDENTICA al turno dopo, e l'API la rifiuta
    // sempre: «`tool_use` ids were found without `tool_result` blocks
    // immediately after». Nessun ritentativo la sblocca, quindi il dispatcher
    // bruciava i suoi due tentativi contro lo stesso muro e consegnava
    // all'umano una card senza niente sotto.
    //
    // Misurato il 17/08 sul db vivo: 20 turni cosi', 2 sessioni, dalle 16:57
    // alle 20:15. Una e' `5cf58e29`, arrivata in review vuota.
    //
    // Qui e non in `agent-loop`: il loop e' gia' corretto quando arriva in
    // fondo: e' la SOPRAVVIVENZA della storia fra un turno e l'altro il punto
    // in cui si rompe, e questo e' l'unico posto che entrambe le sorgenti (la
    // memoria e la storia del chiamante) attraversano. Vedi `history-repair.ts`
    // per perche' si pota invece di inventare risultati finti.
    session.history = pruneDanglingToolUses(session.history);

    // THE CLAIM IS SYNCHRONOUS WITH THE CHECK. `supersedeLiveTurn` returned
    // with `session.abort` empty, and nothing has yielded since: a third
    // caller queued behind the same old turn cannot slip in between and claim
    // the session too. It resumes after this, finds OUR controller, and
    // supersedes us in its turn.
    const abort = new AbortController();
    session.abort = abort;
    // A new turn ends the old keep-alive, whatever way this one ends.
    endKeepAlive(session);
    if (options?.model) session.model = options.model;
    if (options?.stableContext !== undefined) session.stableContext = options.stableContext;
    const turn = this.driveTurn(sessionKey, session, handler, options, abort);
    session.turn = turn;
    return turn;
  }

  /**
   * A turn of this session still running in its own process with no server
   * following it (a restart left it and nothing re-adopted it, e.g. a card
   * with dispatch off). It is followed to its end and its conversation becomes
   * the session's: ending it, as before, threw away what it did since the
   * restart, because the new spawn truncates its journal. A Stop pressed
   * while waiting ends it and is the answer for this turn too.
   */
  private async adoptStrayTurn(sessionKey: string, session: NativeSession): Promise<"none" | "adopted" | { stopped: AbortReason }> {
    if (!nativeDetachedEnabled() || this.detachedLive.has(sessionKey) || this.strayWaits.has(sessionKey)) return "none";
    const wait: { stopped?: AbortReason } = {};
    this.strayWaits.set(sessionKey, wait);
    this.detachedLive.add(sessionKey);
    try {
      let startedAt: number | undefined;
      const end = await awaitStrayTurn(sessionKey, {
        onUsage: (u, model) => recordTurnUsage(sessionKey, u, model ?? session.model ?? DEFAULT_MODEL),
        onFound: (store) => { startedAt = store.createdAt; },
      });
      // Adopted even when a Stop ended the wait: the turn's work up to the
      // Stop is in its `end`, and the store is gone once read.
      if (end) {
        const kept = endHistory(end);
        if (kept) session.history = kept;
        // Its answer goes on its own row too: adopting only the conversation
        // left the model with a final text the chat never showed (card b0fb391e).
        // A turn a person stopped is not answered for them.
        const text = end.stoppedByPerson ? null : finalTextOfHistory(kept);
        if (text) deliverStrayAnswer({ sessionKey, text, startedAt });
        if (end.calibration) session.calibration = end.calibration as Calibration;
        if (end.delegation) session.delegation = createDelegationTracker(undefined, end.delegation);
      }
      if (wait.stopped) return { stopped: wait.stopped };
      return end ? "adopted" : "none";
    } catch (err) {
      console.warn(`[native] ${sessionKey}: could not follow the turn left running:`, err instanceof Error ? err.message : err);
      return wait.stopped ? { stopped: wait.stopped } : "none";
    } finally {
      this.strayWaits.delete(sessionKey);
      if (!this.stopped) this.detachedLive.delete(sessionKey);
    }
  }

  /**
   * ONE TURN PER SESSION, in the runtime and not only at the front door.
   *
   * The CLI serializes turns per session by construction: one child process,
   * one stdin. Here `sendChat` had no guard at all: a second call on a session
   * whose turn was still running overwrote `session.abort` with its own
   * controller, both loops pushed into the SAME `history`, and the first
   * turn's `finally` then cleared the second turn's handle, so
   * `isTurnProcessAlive` answered "dead" for a turn that was alive and the
   * sweeper killed it. Measured on 2026-08-27 and 2026-08-29: the turn the
   * user was told was over kept editing files, its tool blocks landed on the
   * next turn's row, and the shared history ended with a `tool_use` without a
   * `tool_result`, which the API rejects on every following call.
   *
   * By the time a second call reaches this method the front door has already
   * declared the previous turn over (it answers 409 `stream_in_flight` for a
   * live one): whatever is still running here is a zombie. So it is aborted
   * with a cause of its own and AWAITED, and only then does the new turn touch
   * the history. Merely refusing would leave a resumed card waiting behind a
   * zombie until it dies by itself.
   */
  private async supersedeLiveTurn(sessionKey: string, session: NativeSession): Promise<void> {
    for (;;) {
      const live = session.abort;
      if (!live) return;
      console.warn(`[native] ${sessionKey}: a turn is still in flight, superseding it before starting the next one`);
      try { live.abort("superseded" satisfies StopCause); } catch { /* already finished */ }
      const turn = session.turn;
      // A handle with no turn behind it (a session assembled by hand, or a
      // controller left by a failed claim) has no `finally` that will ever
      // clear it: clearing it here is the only way out of this loop.
      if (!turn) { session.abort = undefined; return; }
      // `driveTurn` never rejects; this await only orders the two turns. After
      // it resumes the loop re-checks: the turn that just ended clears its own
      // handle, and the check finds either nothing or a NEWER claimant.
      await turn;
    }
  }

  /** The turn proper. Split from `sendChat` so its promise can be kept on the session. */
  private async driveTurn(
    sessionKey: string,
    session: NativeSession,
    handler: StreamHandler,
    options: { model?: string; history?: ChatMessage[]; systemPrompt?: string; turnId?: string; continuation?: boolean } | undefined,
    abort: AbortController,
  ): Promise<{ runId?: string }> {
    // From here to the end of the turn a message written in this chat joins
    // the turn at its next round (`lib/turn-steer.ts`); closed in `finally`,
    // which hands back whatever the turn did not take.
    const steer = openSteerTarget(sessionKey);
    let detachedJournalLost = false;
    try {
      // Senza una radice i tool di file non si offrono nemmeno: un agente che
      // riceve `read_file` e non ha una workspace prova a indovinare dove sia
      // il progetto, e indovinare significa toccare file a caso. Resta una
      // chat, che è la cosa onesta da essere.
      const workspace = session.workspace;
      // I due elenchi si UNISCONO: un agente che sa programmare ma non sa
      // muovere la card che sta lavorando e' meta' agente, ed e' esattamente
      // com'era prima di questa riga.
      const topics = this.topicsContext(sessionKey);
      const globalOrchestrator = topics?.profile === "global-orchestrator";
      // The process tools need the topic's OWN project, not any workspace: the
      // route resolves the topic, and a configured default root does not count.
      const hasProject = !!getTopicWorkspaceForSession(sessionKey);
      // ── THE GLOBAL MCP FLEET, AND THE LEVER THAT TURNS IT OFF ───────────
      //
      // The servers configured on the machine (`~/.claude.json`) are mounted by
      // `mcp-fleet.ts` once per process; here we only decide whether THIS
      // session pays for them. `mcp_policy = 'bridge-only'` says no, and it is
      // the same lever the CLI has: the tool schemas travel in the context of
      // EVERY call of every round, so a dispatched agent working one task would
      // pay the whole fleet on every turn for tools it never calls.
      // A global coordinator must not inherit an arbitrary MCP fleet. Its
      // registry-gated Topics tools are the whole model-visible capability set.
      const fleetAllowed = !globalOrchestrator
        && readMcpPolicy(sessionKey) !== "bridge-only";
      if (fleetAllowed) await ensureMcpFleet();
      // Composed at every round, not once: `mcpToolSpecs()` is the live fleet,
      // and a child mounted by this very turn must be callable by the next
      // round. `fleetAllowed` and `workspace` stay captured, read once per turn
      // as before: the per-session policy is not the thing that changes.
      // A sub-agent's chat (subagent-nativi) sees what its profile allows, and
      // no delegation tools at the depth cap. Read once per turn: the row does
      // not change under a running turn. Null for every other chat.
      const subagentPolicy = globalOrchestrator ? null : nativeSubagentToolPolicy(sessionKey);
      // Which agent, if any, owns this topic — its own folder is the topic's
      // workspace (`engine.rs`, `folder`) — and that agent's filter, both
      // resolved by the one pure function the turn and its own test share.
      // An unbound or global-orchestrator turn skips the registry read
      // entirely and gets the whole fleet (`turnToolSpecsFor(null, ...)`
      // resolves no agent, so no filter narrows it).
      // The same owner decides the compaction ceiling (`agent-engine.json`),
      // whatever the fleet policy: the registry is read for it too, but only
      // when some agent has a profile, so an empty file costs no extra read.
      const engineProfiles = globalOrchestrator ? { agents: {} } : readAgentEngineSettings();
      const registryAgents = !globalOrchestrator && (fleetAllowed || (options?.continuation !== true && Object.keys(engineProfiles.agents).length > 0))
        ? readAgents(registryHome(), (p) => p.replace(/^~(?=\/|$)/, homedir()))
        : [];
      const turnAgents = fleetAllowed ? registryAgents : [];
      // Not on a continuation: a resume ("carry on", the note after a restart)
      // or a nudge points back at a request that may sit outside the tail
      // compaction never cuts, and the ceiling's low target would drop it
      // (review of PR #1779, reproduced). Those turns keep the window's
      // thresholds; the next turn that brings a request of its own compacts.
      const turnCompactAtTokens = options?.continuation
        ? null
        : compactAtTokensFor(resolveAgentIdForWorkspace(workspace, registryAgents), engineProfiles);
      // Composed fresh every round for the same reason as `mcpToolSpecs()`
      // itself: a child the turn just mounted must be filtered the same way
      // as everything mounted before it.
      const turnMcpToolSpecs = () => turnToolSpecsFor(workspace, turnAgents, readAgentToolsSettings(), mcpFleetStatus(), mcpToolSpecs());
      const tools = () => {
        // This is an ordinary unbound Topic with a special, registry-backed
        // capability profile—not an unbound coding/chat session. Do not append
        // even workspace-free coding tools or the MCP fleet: the five scoped
        // board tools are intentionally its entire model-visible surface.
        if (globalOrchestrator) {
          return topicsToolSpecs("global-orchestrator");
        }
        const all = [
          // No workspace does not mean no tools: the two that resolve no path
          // (the turn's plan, and reading a URL) stay. See `WORKSPACE_FREE_TOOLS`.
          ...(workspace ? CODING_TOOLS : WORKSPACE_FREE_TOOLS),
          ...(topics ? topicsToolSpecs(topics.profile, { hasProject, cwd: workspace }) : []),
          ...(fleetAllowed ? turnMcpToolSpecs() : []),
        ];
        return subagentPolicy ? all.filter((t) => toolAllowedByPolicy(subagentPolicy, t.name)) : all;
      };
      // `resolveClaudeModel()` si rilegge A OGNI TURNO, non solo alla costruzione:
      // altrimenti cambiare il modello in Impostazioni non ha effetto finche' il
      // server non riparte — che e' esattamente il difetto che `resolveClaudeCodeModel`
      // ha gia' pagato una volta per claude-code (vedi il suo commento).
      const turnModel = servedModelId(nativeModelId(session.model ?? resolveClaudeModel() ?? this.config.model ?? newestClaudeId("sonnet")));
      // L'effort si rilegge a ogni turno, come l'autonomia: chi muove lo slider
      // se lo aspetta dal messaggio dopo, non dalla prossima chat.
      const turnEffort = resolveClaudeEffort(this.topicEffort(sessionKey));
      // The output cap is read per turn as well, from the same setting the
      // CLI runtime honours (`claude_max_tokens`, then `CLAUDE_MAX_TOKENS`).
      // This runtime never passed one, so the loop's own default applied to
      // every session whatever the user had set.
      const turnMaxTokens = clampMaxTokens(resolveClaudeMaxTokens());
      // Read now: the route wrote this turn's row, with who sent it, before calling.
      const personWords = personWordsFor(sessionKey);
      const turnOpts: AgentTurnOptions = {
        model: turnModel,
        effort: turnEffort,
        maxTokens: turnMaxTokens,
        // An unbound normal chat gets the truthful no-workspace note. The
        // registry-backed coordinator is different: it intentionally has no
        // workspace and only its five board tools, so adding that ordinary
        // note would falsely advertise web/file capabilities.
        system: [
          nativeSystemPrompt({
            base: options?.systemPrompt, workspace: !!workspace, globalOrchestrator: !!globalOrchestrator,
            delegate: !!topics && !subagentPolicy?.noDelegation,
          }),
          session.stableContext,
        ].filter(Boolean).join("\n\n"),
        reminder: languageReminder(),
        history: session.history,
        // Passed by REFERENCE: every turn restarts from what the previous
        // one measured, instead of from the assumed 4 chars per token.
        calibration: session.calibration,
        ...(turnCompactAtTokens != null ? { compactAtTokens: turnCompactAtTokens } : {}),
        ...(personWords ? { personWords } : {}),
        // Only where spawn_agent exists: a nudge toward a tool the chat lacks is noise.
        ...(workspace && topics && !globalOrchestrator && !subagentPolicy?.noDelegation
          ? { delegation: (session.delegation ??= createDelegationTracker()) }
          : {}),
        tools,
        // Il segnale scende FIN DENTRO il comando: il ciclo guarda l'abort in
        // cima al giro, ma un turno sta quasi sempre fermo dentro un tool, e
        // da lì quel controllo non si raggiunge. Vedi `ToolContext.signal`.
        // `sessionKey` travels with the tool context so a command the native
        // runtime spawns can be attributed to THIS session by the swap
        // freezer: its child is a child of the server, and without an owner
        // nothing tells it apart from Topics' own processes.
        toolContext: { workspace: workspace ?? "", signal: abort.signal, sessionKey },
        topics: topics ?? undefined,
        ...(subagentPolicy ? { allowTool: (name: string) => toolAllowedByPolicy(subagentPolicy, name) } : {}),
        // Il livello di autonomia si RILEGGE a ogni turno, non si memorizza
        // sulla sessione: chi lo cambia in chat si aspetta che valga dal
        // messaggio dopo, non dalla prossima chat.
        autonomy: levelFor(readTopicAutonomy(sessionKey)),
        // The user's hooks file, re-read at every event by the runner itself:
        // no snapshot here either, for the same reason as the autonomy.
        hooks: defaultLifecycleHooks(),
        sessionId: sessionKey,
        signal: abort.signal,
        // L'USO SI DEPOSITA A OGNI GIRO, non a fine turno.
        //
        // Il registro è quello che il dispatcher rilegge ogni quattro secondi
        // per il chip vivo della card. Depositando solo il totale finale, quel
        // chip restava fermo per l'intero turno — che su un agente dispacciato
        // sono decine di minuti — e al primo turno mostrava zero token: i token
        // «non scorrevano più». Un giro alla volta il numero cresce mentre il
        // lavoro succede, ed è anche l'unico modo di contare un turno che
        // finisce annullato o in errore, dove il totale non torna a nessuno.
        // TWO listeners, because the tally has two destinations and only one
        // of them was ever wired.
        //
        // `recordTurnUsage` feeds the in-memory registry the dispatcher polls
        // for the card's live chip. `handler.onCallUsage` is the OTHER door:
        // the chat route accumulates it, writes it onto the message row and
        // broadcasts it to the client, which is what makes a turn's token
        // count visible in the chat and survive a reload.
        //
        // The native runtime never called the second one - `grep -c
        // onCallUsage server/providers/native/` was 0, while claude-code
        // calls it - so every row written since sessions moved to this
        // runtime carries a NULL. Measured on the live DB on 2026-08-29: 0 of
        // 147 assistant rows in 24h had a token count, and the last one that
        // did was from 2026-08-24.
        //
        // No double count: this door ACCUMULATES per round, while `onDone`
        // hands over the turn total and the route ASSIGNS it at finalize.
        onRoundUsage: (u) => {
          recordTurnUsage(sessionKey, u, turnModel);
          try { handler.onCallUsage?.({ ...toProviderUsage(u), model: turnModel }); }
          catch { /* the measurement never stops the work */ }
        },
        takeSteer: () => steer.take((text) => turnOpts.personWords?.push({ at: new Date().toISOString(), text: text.trim() })),
      };
      let requestedAt = Date.now();
      turnOpts.onRequestStart = () => { requestedAt = Date.now(); };
      if (!nativeTurnsInServer()) {
        const spec: TurnSpec = {
          v: 1,
          sessionKey,
          model: turnModel,
          effort: turnEffort,
          maxTokens: turnMaxTokens,
          system: turnOpts.system,
          reminder: turnOpts.reminder,
          history: session.history,
          calibration: session.calibration,
          ...(turnCompactAtTokens != null ? { compactAtTokens: turnCompactAtTokens } : {}),
          ...(personWords ? { personWords } : {}),
          ...(turnOpts.delegation ? { delegation: turnOpts.delegation.state() } : {}),
          tools: globalOrchestrator
            ? topicsToolSpecs("global-orchestrator")
            : [
              ...(workspace ? CODING_TOOLS : WORKSPACE_FREE_TOOLS),
              ...(topics ? topicsToolSpecs(topics.profile, { hasProject, cwd: workspace }) : []),
            ],
          mcpTools: !globalOrchestrator && fleetAllowed ? turnMcpToolSpecs() : [],
          policy: subagentPolicy ? { allowed: subagentPolicy.allowed ? [...subagentPolicy.allowed] : null, noDelegation: subagentPolicy.noDelegation } : null,
          autonomy: turnOpts.autonomy,
          workspace: workspace ?? "",
          topics: topics ?? null,
          ...(topics ? { topicsTools: topicsToolNames() } : {}),
          server: { baseUrl: topicsAppBaseUrl(), topicsHome: topicsHome() },
          hold: providerHold(),
          guards: hostGuards(),
          processes: { serverPid: process.pid, owned: await ownedProcesses(sessionKey) },
        };
        const r = await this.runDetached(sessionKey, session, spec, handler, abort, turnModel, () => {
          steer.forwardTo((item) => steerDetachedTurn(sessionKey, item));
        });
        // The conversation comes back whole: compaction and the language
        // reminder rewrite it in place inside the turn.
        if (r.end) {
          const kept = endHistory(r.end);
          if (kept) session.history = kept;
          if (r.end.calibration) session.calibration = r.end.calibration as Calibration;
          if (r.end.delegation) session.delegation = createDelegationTracker(undefined, r.end.delegation);
          // No conversation came back: the session keeps its own, and a ping on it would be a guess.
          if (kept) this.keepCacheWarm(sessionKey, session, { model: turnModel, effort: turnEffort, maxTokens: turnMaxTokens, system: turnOpts.system, history: session.history, tools: turnOpts.tools }, r.lastRequestAt ?? requestedAt);
        } else {
          // No `end`: the process died and its history went with it. The
          // next turn rebuilds the conversation from the DB.
          detachedJournalLost = true;
          this.sessions.delete(sessionKey);
        }
        recordUnlessDeposited(sessionKey, { ...detachedTurnEnd(r), turnId: options?.turnId });
        return {};
      }
      const out = await runAgentTurn(turnOpts, handler);
      // Only what a request body is made of: the turn's handler and signal
      // must not live on in the timer for 15 minutes.
      const { model, effort, maxTokens, system, history, tools: turnTools } = turnOpts;
      this.keepCacheWarm(sessionKey, session, { model, effort, maxTokens, system, history, tools: turnTools }, requestedAt);
      // Il perché della fine si deposita dove il resto del server lo cerca:
      // è lo stesso registro che usano le CLI, e senza questo un turno
      // dispacciato non saprebbe dire com'è finito.
      recordUnlessDeposited(sessionKey, { ...out.turnEnd, turnId: options?.turnId });
      // L'uso NON si deposita qui: ci ha già pensato `onRoundUsage`, giro per
      // giro. Sommare anche `out.usage` — che di quei giri è la somma —
      // conterebbe ogni token due volte.
      return {};
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // Un abort chiesto da noi non è un guasto: è la risposta a uno stop.
      // CHI l'ha chiesto viaggia dentro il segnale. Se non c'è (un `abort()`
      // senza argomenti, da una strada che non si è dichiarata) NON si
      // indovina: resta `cancelled` senza causa, e `cancelledNotice` su quel
      // ramo scrive comunque un cartello. Qui prima c'era `"user"` fisso, ed è
      // esattamente la bugia che ha fatto sparire la spiegazione dalla chat.
      if (abort.signal.aborted) {
        const causa = stopCauseFromSignal(abort.signal);
        const end: TurnEndInfo = causa ? cancelled(causa) : { end: "cancelled" };
        recordTurnEnd(sessionKey, { ...end, turnId: options?.turnId });
        handler.onAborted?.({ result: "", turnEnd: end });
        return {};
      }
      handler.onError(detail);
      recordTurnEnd(sessionKey, { end: "error", cause: "provider-error", detail, turnId: options?.turnId });
      return {};
    } finally {
      // Stop stops: what the person wrote meanwhile is not sent on by itself.
      // A detached turn whose journal ended without `end` may have read what
      // it was sent: that is the sender's call, not a blind resend.
      steer.close({
        stoppedByPerson: abort.signal.aborted && stopCauseFromSignal(abort.signal) === "user",
        journalLost: detachedJournalLost,
      });
      // ONLY ITS OWN HANDLE. An unconditional clear is how the first turn's
      // end made the second turn look dead: the handle is released by the turn
      // that set it, and a newer claimant's stays where it is.
      if (session.abort === abort) {
        session.abort = undefined;
        session.turn = undefined;
        // Idle counts from the END of the turn: a turn longer than the TTL was
        // evicted by the next sweep, a minute after it answered.
        session.lastUsedAt = Date.now();
      }
    }
  }

  /**
   * `reason` è OBBLIGATORIO, e non ha un default.
   *
   * Un default qui sarebbe una risposta inventata a una domanda che il
   * chiamante sa già: tutti e tre i chiamanti veri (`/api/chat/abort` →
   * "user", i due watchdog di `routes/chat.ts` → "watchdog") la passano. Ed
   * era proprio un default — `= "user"` — a trasformare uno spegnimento del
   * server in «l'utente ha premuto stop», che è il difetto del 20/08. Se un
   * domani nasce una quarta strada, il compilatore la ferma qui invece di
   * lasciarle raccontare una bugia plausibile.
   */
  /**
   * The turn in its own process, the only place a turn runs in when native
   * turns are detached. A process that cannot start, for its binary
   * (`TurnHostStartError`) or for the broker, throws: the turn fails in the chat
   * with the reason, never moves into the server.
   */
  private async runDetached(
    sessionKey: string,
    session: NativeSession,
    spec: TurnSpec,
    handler: StreamHandler,
    abort: AbortController,
    model: string,
    onStarted?: () => void,
  ): Promise<DetachedTurnResult> {
    session.detached = true;
    this.detachedLive.add(sessionKey);
    try {
      // Throws only while starting the process (`runDetachedTurn`): once it
      // runs, every ending arrives through the journal.
      return await runDetachedTurn(spec, handler, {
        signal: abort.signal,
        onUsage: this.usageListener(sessionKey, handler, model),
        onStarted,
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.error(`[native] ${sessionKey}: ${why}`);
      if (err instanceof TurnHostStartError) throw err;
      throw new Error(`The turn could not start: the process that hosts the turns did not answer (${why}). Try again in a minute. If it keeps happening, that process is stuck: end the one with "ai-bridge" in its command line and Topics starts a new one at the next message. Restarting the server does not replace it.`);
    } finally {
      session.detached = false;
      // `stop()` clears the set on shutdown: a turn still running stays in
      // the broker for the next server, and must not be counted as ours.
      if (!this.stopped) this.detachedLive.delete(sessionKey);
    }
  }

  /** Per-round usage: the dispatcher's live registry and the chat row (see `driveTurn`). */
  private usageListener(sessionKey: string, handler: StreamHandler, fallbackModel: string): (u: RoundUsage, model: string | null) => void {
    return (u, journalModel) => {
      // The journal's own model wins: after a restart nothing in memory knows it.
      const model = journalModel ?? fallbackModel;
      recordTurnUsage(sessionKey, u, model);
      try { handler.onCallUsage?.({ ...toProviderUsage(u), model }); }
      catch { /* the measurement never stops the work */ }
    };
  }

  /**
   * Find a turn again after a server restart (see `AIProvider.reattach`).
   * Only a detached turn can be found: an in-process one died with the server.
   */
  async reattach(sessionKey: string, handler: StreamHandler, _opts: { rowId?: string } = {}): Promise<ReattachOutcome> {
    // With detached turns off a native store can still be in the broker, from
    // before the switch: it is read all the same, as long as there is a broker.
    // Without one there is nothing to find, and the route must hear it.
    if (!nativeDetachedEnabled() && !aiBridgeEnabled()) {
      try { handler.onError("the turn's process is gone: native turns do not run in their own process here"); } catch { /* guarded */ }
      return "dead";
    }
    const fallbackModel = this.sessions.get(sessionKey)?.model ?? DEFAULT_MODEL;
    let r: Awaited<ReturnType<typeof reattachDetachedTurn>>;
    try {
      r = await reattachDetachedTurn(sessionKey, handler, { onUsage: this.usageListener(sessionKey, handler, fallbackModel) });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(`[native] ${sessionKey}: reattach failed:`, why);
      try { handler.onError(`could not find the turn's process again: ${why}`); } catch { /* guarded */ }
      return "dead";
    }
    if (r.outcome === "dead") return r.outcome;
    this.detachedLive.add(sessionKey);
    void r.done.then((res) => {
      if (!this.stopped) this.detachedLive.delete(sessionKey);
      // The conversation the turn ended with is the session's from now on.
      if (res.end) {
        const s = this.sessionFor(sessionKey);
        const kept = endHistory(res.end);
        if (kept) s.history = kept;
        if (res.end.calibration) s.calibration = res.end.calibration as Calibration;
        if (res.end.delegation) s.delegation = createDelegationTracker(undefined, res.end.delegation);
        const warm = res.end.warm;
        if (kept && warm && !this.stopped) {
          const tools = warm.tools;
          this.keepCacheWarm(sessionKey, s, { model: warm.model, effort: warm.effort ?? null, maxTokens: warm.maxTokens, system: warm.system, history: s.history, tools: () => tools }, res.lastRequestAt ?? Date.now());
        }
      }
      recordTurnEnd(sessionKey, detachedTurnEnd(res));
    }).catch((err) => {
      // Nobody awaits this chain: a throw here is an unhandled rejection, and
      // that shuts the whole server down with every chat in flight.
      console.warn(`[native] ${sessionKey}: adopting the reattached turn's end failed:`, err instanceof Error ? err.message : err);
    });
    return r.outcome;
  }

  /**
   * Whether `reattach` can find anything: only a detached turn outlives the
   * server. Read by `providerSurvivesRestart`, so with detached turns off a
   * native card holds the restart again instead of being cut by it.
   */
  reattachEnabled(): boolean {
    return nativeDetachedEnabled();
  }

  /**
   * This server follows a turn of this session running in its own process
   * (not one that fell back to running here). Such a turn outlives a restart,
   * so the restart need not wait for it.
   */
  turnRunsDetached(sessionKey: string): boolean {
    // While a turn left running is awaited, this session's new message exists
    // only in this process: a restart would lose it, so the gate must wait.
    return this.detachedLive.has(sessionKey) && !this.strayWaits.has(sessionKey);
  }

  /** Whether the broker still runs a turn for this session (the dispatcher's probe). */
  async hasLiveSession(sessionKey: string): Promise<boolean> {
    if (!nativeDetachedEnabled()) return false;
    let info: { alive: boolean; endOffset: number; createdAt?: number } | undefined;
    try { info = (await getAiBridgeClient().list()).find((x) => x.id === brokerIdFor(sessionKey)); }
    catch { return false; }
    if (!info) return false;
    if (info.alive) return true;
    // ENDED WHILE NO SERVER WAS LISTENING: the process is gone but its journal
    // holds the ending, and the row is still open. Re-adopting reads that
    // ending (`reattach` answers "completed"); resuming would redo the turn.
    // Only a store at least as new as the open row is that row's turn: an
    // older one is a turn before it, whose text would replace the row's.
    return deadStoreIsOpenRowsTurn(info, openRowSince(sessionKey));
  }

  /** Live detached turns, by session key, for the boot. */
  async liveDetachedSessions(): Promise<Set<string>> {
    if (!nativeDetachedEnabled()) return new Set();
    return liveDetachedSessions();
  }

  async abort(sessionKey: string, _runId: string | undefined, reason: AbortReason): Promise<void> {
    const waiting = this.strayWaits.get(sessionKey);
    if (waiting) waiting.stopped = reason;
    // A turn found again after a restart has no controller in this process:
    // the Stop goes straight to its own.
    if (this.detachedLive.has(sessionKey) && !this.sessions.get(sessionKey)?.abort) {
      await abortDetachedTurn(sessionKey, reason);
      return;
    }
    const s = this.sessions.get(sessionKey);
    if (!s?.abort) return;
    // La ragione entra NEL segnale: `signal.reason` è dove la piattaforma la
    // mette, ed è l'unico posto che non può divergere dal segnale stesso.
    // Nessuna traduzione: `AbortReason` è per costruzione un sottoinsieme di
    // `StopCause`, ed è per questo che è definito come tale — due vocabolari
    // per la stessa cosa avrebbero avuto bisogno di una tabella, e una tabella
    // è un posto in cui divergere.
    s.abort.abort(reason satisfies StopCause);
  }

  /**
   * Completion senza tool e fuori dalla sessione: titoli, digest, le cose di
   * servizio. Una storia usa-e-getta, così non entra nel contesto del turno
   * vero — stesso patto degli altri provider.
   */
  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<CompletionResult> {
    const history: AgentMessage[] = messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: typeof m.content === "string" ? m.content : String(m.content ?? ""),
    }));
    let text = "";
    const model = this.completionModel(options);
    // Each round priced on its own: Haiku 5.5 picks its rate card per request,
    // so the sum of the rounds is the bill, the price of their total is not.
    // Null as soon as one round cannot be priced.
    const priced: { usd: number | null } = { usd: 0 };
    const signal = options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined;
    const onRoundUsage = (round: RoundUsage) => {
      const usd = apiCallCostUsd(model, round);
      priced.usd = priced.usd === null || usd === null ? null : priced.usd + usd;
    };
    const workspace = this.config.defaultWorkspace ?? "";
    const out = !nativeTurnsInServer() ? await runHostedCompletion({ purpose: options?.purpose, history, model, effort: options?.reasoningEffort, workspace, signal }, onRoundUsage) : await runAgentTurn(
      {
        model,
        effort: options?.reasoningEffort,
        signal,
        history,
        tools: () => [],
        // Sent once, never continued: no cache write on the last message.
        cacheMode: "oneShot",
        toolContext: { workspace },
        onRoundUsage,
      },
      {
        onTextDelta: (c) => { text += c; },
        onToolStart: () => {},
        onToolResult: () => {},
        onDone: () => {},
        onError: () => {},
      },
    );
    // The usage goes back with the text: it used to be dropped here, so every
    // judge and title on this engine cost something nobody could read.
    // A failed turn without credentials returns zero usage; the side-call ledger treats it as unmeasured.
    const u = out.usage;
    return {
      content: out.text || text,
      usage: {
        promptTokens: u.input + u.cacheRead + u.cacheWrite,
        completionTokens: u.output,
        cacheReadTokens: u.cacheRead,
        cacheCreationTokens: u.cacheWrite,
        cacheCreation1hTokens: u.cacheWrite1h,
        model,
        ...(priced.usd !== null ? { costUsd: priced.usd } : {}),
      },
      ...(out.turnEnd.end === "error" ? { error: out.turnEnd.detail ?? "error" } : {}),
    };
  }

  /** The model `complete()` runs: the one asked for, else the configured one. */
  completionModel(options?: CompletionOptions): string {
    return servedModelId(nativeModelId(options?.model ?? this.defaultModel()));
  }

  /**
   * Keeps a session's prompt cache warm while the person reads its answer: a
   * ping every {@link KEEP_ALIVE_EVERY_MS}, for as long as the session itself
   * is idle up to {@link KEEP_ALIVE_FOR_MS}. Past that the 1h cache still holds
   * the prefix on its own, and the session stays in memory as long
   * ({@link SESSION_TTL_MS}), so the next turn sends the same prefix. A new turn, an eviction, a reset or a stop ends it:
   * each tick checks, so no other path has to remember to clear the timer.
   *
   * Each ping is due {@link KEEP_ALIVE_EVERY_MS} after the START of the
   * request that last touched the cache (`requestedAt`, then each ping's own
   * start): counted from the end of a long answer, the first ping came after
   * the cache had expired and wrote the whole prefix again.
   */
  private keepCacheWarm(sessionKey: string, session: NativeSession, opts: RoundRequestOptions, requestedAt: number): void {
    endKeepAlive(session);
    if (!keepAliveEnabled() || !endsWithAnswer(session.history)) return;
    const chain = session.keepAliveChain;
    const endedAt = Date.now();
    let touchedAt = requestedAt;
    // Still this session (not evicted, reset or stopped), still this chain,
    // and no turn running: a running turn refreshes the cache itself, and its
    // end starts a new chain.
    const waiting = () => this.sessions.get(sessionKey) === session && !session.abort && session.keepAliveChain === chain;
    let pings = 0;
    // A timer can fire late (the Mac asleep, the event loop blocked): the
    // cache's life and the session's are checked again when it fires, not
    // only when it was set. A late ping would write the prefix again.
    const expired = () => {
      const now = Date.now();
      if (now - touchedAt >= CACHE_LIFETIME_MS) return true;
      return now - endedAt > KEEP_ALIVE_FOR_MS;
    };
    const schedule = () => {
      const now = Date.now();
      // Already expired (a last request longer than the cache's life): a ping
      // would write the prefix again, not read it.
      if (now - touchedAt >= CACHE_LIFETIME_MS) return;
      const due = touchedAt + KEEP_ALIVE_EVERY_MS;
      if (due - endedAt > KEEP_ALIVE_FOR_MS) return;
      session.keepAlive = setTimeout(() => { void tick(); }, Math.max(0, due - now));
      (session.keepAlive as unknown as { unref?: () => void }).unref?.();
    };
    const tick = async () => {
      if (!waiting() || expired()) return;
      session.keepAlive = undefined;
      try {
        // Signed out since the turn: nothing to keep warm.
        const token = await getAccessToken();
        if (!token || !waiting() || expired()) return;
        const startedAt = Date.now();
        const u = !nativeTurnsInServer() ? await pingFromHost(opts, session.workspace) : await pingPromptCache(opts, token, session.workspace);
        touchedAt = startedAt;
        pings++;
        console.log(
          `[native] keepalive: at=${new Date().toISOString()} session_key=${sessionKey} ping=${pings} `
          + `input=${u.input} cache_read=${u.cacheRead} cache_write=${u.cacheWrite}`,
        );
      } catch (err) {
        console.warn(`[native] keepalive failed for ${sessionKey}: ${(err as Error)?.message ?? err}`);
        return;
      }
      if (waiting()) schedule();
    };
    schedule();
  }

  /** `/compact` typed in a chat on this engine (CMDUI-06): see `compactSessionNow`. */
  compactNow(sessionKey: string): CompactNowResult {
    return compactSessionNow(this.sessionFor(sessionKey));
  }

  async resetSession(sessionKey: string): Promise<void> {
    this.sessions.delete(sessionKey);
  }

  async listModels(): Promise<string[]> {
    return nativeCatalog(await liveModelIds());
  }

  /** Reads the live setting, as every turn does: the copy taken at boot stays old when the setting moves to a newer model. */
  defaultModel(): string {
    return resolveClaudeModel() ?? this.config.model ?? newestClaudeId("sonnet");
  }

  /** The windows `/v1/models` declares for this catalog: they beat the table (1M for a bare 5.6, not 200K). */
  contextWindows(): Record<string, number> {
    return declaredWindows(nativeCatalog(), cachedLiveModels());
  }

  /** The Claude plan this runtime signs in with: the same credentials as the
   *  CLI (`readCredentials`), so the same two labels. `topics` is the default
   *  runtime, so without this the «AI providers» tail never named the plan
   *  for most people (`claude/subscription.ts`). */
  subscription(): ClaudeSubscription | null {
    return readClaudeSubscription();
  }

  /** The snapshot asks this before `subscription()`: the plan is read off the loop, with a deadline. */
  refreshSubscription(): Promise<void> {
    return refreshClaudeSubscription();
  }

  async diagnose(): Promise<ProviderDiagnostic> {
    const creds = await readCredentialsOffLoop();
    const requirements = [
      {
        key: "claude-oauth",
        label: "Credenziali Claude",
        present: Boolean(creds),
        hint: creds
          ? undefined
          : "Nessun login trovato. Esegui `claude` e fai /login una volta: il runtime legge quel file.",
      },
    ];
    if (!creds) {
      return { name: this.name, status: "unavailable", requirements, lastError: "nessuna credenziale" };
    }
    // Qui la validità si verifica DAVVERO, al contrario di `connected`: la
    // diagnostica la chiede una persona che vuole sapere se funziona, e vale
    // la chiamata di rete.
    try {
      const tok = await getAccessToken();
      return {
        name: this.name,
        status: tok ? "ready" : "unavailable",
        requirements,
        // A renewal that only lives in memory works until the server restarts:
        // after that the dead token on disk means a /login. Say so now.
        lastError: tok ? unsavedCredentialsError() ?? undefined : "token non rinnovabile: rifai /login con la CLI",
      };
    } catch (err) {
      return {
        name: this.name,
        status: "unavailable",
        requirements,
        lastError: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

/**
 * Il livello di autonomia scritto sul topic di questa sessione.
 *
 * Lettura stretta sulla riga, come fa `claude-code` per gli stessi override:
 * passare da `getTopicBySessionKey` creerebbe un import circolare con utils.ts.
 *
 * Un errore qui NON deve alzare i permessi: si torna `null`, che `levelFor`
 * traduce nel default (`auto-apply`). Il verso giusto in cui sbagliare è verso
 * il basso — una tabella assente non può diventare un lasciapassare.
 */
/**
 * The session's MCP policy, or null when there is no topic behind this key.
 *
 * Same column the CLI branch reads in `writeMcpConfigForSession`: one question,
 * one answer, taken from the same place. Reading it differently on the two
 * runtimes is exactly how they would drift.
 */
function readMcpPolicy(sessionKey: string): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the database module is loaded at the first call, not when the provider registers
    const { getDatabase } = require("../../../scripts/lib/db/db");
    const row = getDatabase()
      .prepare("SELECT mcp_policy FROM topics WHERE session_key = ? LIMIT 1")
      .get(sessionKey) as { mcp_policy?: string | null } | undefined;
    return row?.mcp_policy ?? null;
  } catch {
    return null;
  }
}

function readTopicAutonomy(sessionKey: string): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the database module is loaded at the first call, not when the provider registers
    const { getDatabase } = require("../../../scripts/lib/db/db");
    const row = getDatabase()
      .prepare("SELECT autonomy_level, permission_policy, project_path FROM topics WHERE session_key = ? LIMIT 1")
      .get(sessionKey) as { autonomy_level?: string | null; permission_policy?: string | null; project_path?: string | null } | undefined;
    if (!row) return null;
    // The permission policy (topic, project, app default) sits above the level.
    // «Approva per me» has no reviewer channel in this engine: it keeps the
    // topic's own level, which already carries the engine's fixed refusals.
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded at the first call, like the database
    const { effectivePolicyForTopic, legacyAutonomyForPolicy } = require("../../lib/permission-policy");
    // The stored level can lag the policy (a leftover «yolo» under a stricter default): the policy decides.
    return legacyAutonomyForPolicy(effectivePolicyForTopic(getDatabase(), row));
  } catch {
    return null;
  }
}

