/**
 * The agent round: ask, run, send back, repeat.
 *
 * THIS IS THE PIECE THE CLI DID FOR US, and the only reason Topics depended on
 * an external binary in order to work. An agent turn is not a reply: it is a
 * CONVERSATION with the machine in the middle. The model asks to read a file, we
 * read it, we send it back, it asks to edit it, and so on until it is done.
 * Every round is a fresh HTTP request with a history that keeps growing.
 *
 * ONE PROCESS, N SESSIONS — the real win, and it comes from here. A CLI is a
 * WHOLE Node process per session (~206 MB measured on this machine): eight
 * agents are ~1.7 GB of processes alone, and the machine started paging. Here a
 * session is an array of messages in memory: it costs its own tokens, not a
 * process. Eight agents are eight arrays inside the server that is already up.
 *
 * STREAMING IS MANDATORY, not a luxury: without it a long turn arrives all at
 * once after minutes of silence, and the Topics UI is built on deltas
 * (`onTextDelta`, `onToolStart`). SSE is parsed by hand because the shape is
 * simple and one more dependency on a path this central is paid for forever.
 */

import { isBlankForApi } from "./blank-text";
import { AllAccountsExhaustedError, switchAccountAfterExhaustion, getAccessToken, recoverAfter401 } from "../../../scripts/lib/auth/auth";
import { claudeCliUserAgent } from "../../../scripts/lib/auth/cli-user-agent";
import {
  ApiHeadersTimeoutError, ApiHttpError, ApiStreamError, ApiTransportError, parseRetryAfter, retryRound,
  DEFAULT_RETRY_POLICY, type RetryPolicy,
} from "./retry";
import { saturationHold, releaseHoldIfFreed } from "./usage-window";
import { liftApiDownHold, providerHold } from "../../lib/provider-hold";
import { CODING_TOOLS, executeTool, type ToolContext, type ToolResult, type ToolSpec } from "./tools";
import { detectUserInputRequest } from "../ask-user-detector";
import { extractPartialToolArgs, partialArgsEvery, partialArgsLength, samePartialArgs } from "../partial-tool-input";
import type { ProviderUsage } from "../types";
import { decide, DEFAULT_AUTONOMY, turnTempDir, watchTurnCreations, type TurnScope } from "./permissions";
import { worktreeRootDir } from "../../services/worktree-root";
import { getAppSettings } from "../../services/app-settings";
import { splitErasableFolders } from "../../lib/deletable-folders";
import { PRODUCTION_CHECKOUT_ROOT } from "../../lib/live-checkout-branch-guard";
import { randomUUID } from "crypto";
import { resolve } from "path";
import { applyPromptCache, type PromptCacheMode } from "../prompt-cache";
import {
  windowFor, clipToolResult, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS,
  estimateChars, DEFAULT_CHARS_PER_TOKEN, enforceImageHistoryBudget,
} from "./compaction";
import { MAX_TOKENS_RESUME_PROMPT, type PersonWord } from "./compaction-user-words";
import {
  compactIfNeeded, recoverFromFullContext, recoverFromImageFailure, calibrateFrom, overheadCharsFor, type Calibration,
} from "./context-window";
import { normalizeImage } from "./image-normalize";
import { countImageViews } from "./image-views";
import { isTopicsTool, executeTopicsTool, type TopicsToolContext } from "./topics-tools";
import { isMcpTool, executeMcpTool } from "./mcp-fleet";
import { isDeferrableTool, runToolSearch, TOOL_SEARCH_NAME, withDeferredMcp } from "./tool-deferral";
import type { AutonomyLevel } from "../../../shared/types";
import type { StreamHandler } from "../types";
import type { TurnEndInfo } from "../stop-reason";
import { stopCauseFromSignal } from "../stop-reason";
import { splitLongWindow, betaHeader, spiegaErrore } from "./long-window";
import { thinkingConfigFor, DEFAULT_MAX_TOKENS, modelMaxOutputTokens } from "../../lib/native-parity";
import { ROUTE_HOOKED_TOOLS, type LifecycleHookRunner } from "../../services/lifecycle-hooks";
import { anthropicMessagesUrl, engineHoldUntil, engineJustGaveUp, workingDirectoryHeader } from "./base-url";
import type { createDelegationTracker } from "../../lib/delegation-policy";

const API_VERSION = "2023-06-01";

/**
 * L'intestazione che l'OAuth di Claude Code richiede.
 *
 * NON è cosmetica e non è un travestimento: è il contesto d'uso che quel token
 * autorizza. Un token OAuth di Claude Code presentato senza questa riga viene
 * rifiutato — la sessione è quella di Claude Code, e va dichiarata per quella
 * che è. Verificato il 2026-08-16: con la riga, HTTP 200; senza, 401.
 */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Quanti giri di tool prima di fermarsi. Un agente in loop non deve girare
 * all'infinito — ma questo tetto CONTA IL LAVORO, non riconosce un loop, e a 60
 * i due erano indistinguibili.
 *
 * Misurato il 18-19/08/2026 sul log del server: `fermato dopo 60 giri di tool`
 * cento volte, su SESSANTASETTE topic distinti. Non è una manciata di agenti
 * impazziti: è il tetto che sega il lavoro normale. Un compito vero — «verifica
 * lo skeleton di tutta l'app» — di giri ne fa centinaia.
 *
 * Cosa costava. Il turno finisce `provider-error`, il dispatcher aspetta 60s e
 * riprende la STESSA sessione (quindi il lavoro non si perde), ma
 * `FREE_PROVIDER_ERRORS` è 3: dal quarto singhiozzo la card inizia a pagare
 * tentativi, e a tentativi finiti viene consegnata in review a metà. Sulla card
 * l'umano legge «Errore del provider» per una cosa che non è un errore e non è
 * del provider.
 *
 * 300 lascia finire un compito grosso dentro il primo giro e tiene comunque un
 * fondo alla corsa: 3 finestre da 300 sono 900 giri prima che una card paghi
 * qualcosa. Regolabile senza ricompilare per il caso raro che sfora davvero.
 */
/** Resumes after a round cut by the output cap, per turn. */
export const MAX_TOKENS_RETRIES = 3;
export const MAX_ITERATIONS = Number(process.env.TOPICS_MAX_TOOL_ROUNDS) || 300;

export interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  thinking?: string;
  /** La firma del pensiero: arriva a pezzi via `signature_delta`, e senza di
   *  lei il blocco non e' rimandabile indietro. */
  signature?: string;
  /** The arguments arrived truncated (the round was cut while the model was
   *  writing them) and `input` is a fallback empty object, not the call the model
   *  meant to make. Whoever reads this block must NOT treat it as a successful
   *  call. */
  inputTruncated?: boolean;
  /** Il corpo di un `redacted_thinking`, che l'API rimanda cifrato. */
  data?: string;
  /** The tool a `tool_reference` loads (`tool-deferral.ts`). */
  tool_name?: string;
}

export interface AgentMessage {
  role: "user" | "assistant";
  content: string | Block[];
}

export interface AgentTurnOptions {
  model: string;
  maxTokens?: number;
  system?: string;
  /** The tier the user picked (`low`...`max`): see `thinkingConfigFor`. */
  effort?: string | null;
  /**
   * The tool registry, read once PER ROUND rather than once per turn.
   *
   * A thunk and not an array because a server's tool list is alive: the agent
   * can mount a gateway child mid-turn, and with a frozen array the tool it
   * just created would be invisible until the next turn. The result is
   * byte-identical from round to round until the fleet actually changes, so
   * the cached prefix survives; when it does change the prefix is invalidated,
   * and that is the price worth paying over a round wasted on unknown tools.
   */
  tools?: () => ToolSpec[];
  /**
   * The schemas are only a hint to the model: a sub-agent's chat (subagent-
   * nativi) refuses at execution too a tool its profile or its depth denies.
   */
  allowTool?: (name: string) => boolean;
  /**
   * Called as each request leaves, retries included. The prompt cache lives
   * from the START of the request that last read or wrote it, so the cache
   * keep-alive counts from here, not from the end of the answer.
   */
  onRequestStart?: () => void;
  toolContext: ToolContext;
  /** La conversazione finora. Viene ESTESA in place: è la memoria della sessione. */
  history: AgentMessage[];
  /**
   * How the prompt cache is marked (`prompt-cache.ts`). Default `conversation`:
   * a session turn, continued later. `oneShot` for `complete()`, which is sent
   * once and never continued, so writing its last message to the cache is pure cost.
   */
  cacheMode?: PromptCacheMode;
  /** Cosa l'agente può fare su questa macchina. Vedi `permissions.ts`. */
  autonomy?: AutonomyLevel;
  /**
   * The user's lifecycle hooks (`~/.topics/hooks.json`, HOOKS-01). The
   * `pre-tool` one runs here, AFTER `decide` has allowed a tool, so it can
   * only take away, never grant. `turn-end` is NOT run by the loop: awaiting
   * it here would hold the stream open for the hook's duration, and the route
   * fires it after the turn has been finalised. Absent = the round is exactly
   * what it was before hooks existed: the tests and `complete` never pass one.
   */
  hooks?: LifecycleHookRunner;
  /** What the hooks read as `session_id`; empty when the caller has none. */
  sessionId?: string;
  /**
   * I mestieri di Topics (card, browser, agenti). Assente = l'agente sa solo
   * programmare: è il caso di `complete` e dei test, non quello di una chat.
   */
  topics?: TopicsToolContext;
  /**
   * Il segnale che annulla il turno.
   *
   * Porta con sé anche la RAGIONE: chi annulla passa una {@link StopCause} a
   * `abort(reason)`, e il ciclo la rilegge da `signal.reason` quando serve.
   * Niente callback e niente campo parallelo — il segnale e il perché sono la
   * stessa cosa, e tenerli in due posti è tenere due verità.
   */
  signal?: AbortSignal;
  /**
   * L'uso di OGNI GIRO, appena il giro finisce.
   *
   * Il totale torna comunque a fine turno, ma «a fine turno» per un agente
   * dispacciato vuol dire dopo venti minuti e trecento giri di tool: chi guarda
   * la card vedeva il contatore fermo per tutto quel tempo, e a zero al primo
   * turno. Il ticker della board rilegge il registro ogni quattro secondi, e
   * quindi ha bisogno che il registro cresca DURANTE il turno.
   *
   * È un DELTA, non il progressivo: chi lo riceve somma. E vale anche per i
   * turni che finiscono male — un turno annullato o andato in errore ha bruciato
   * i giri che ha fatto, e prima quei token non arrivavano da nessuna parte.
   */
  onRoundUsage?: (usage: RoundResult["usage"]) => void;
  /**
   * How many times, and how long apart, a failed API call is tried again.
   * Tests pass a policy measured in milliseconds; production takes the
   * default from `retry.ts`, the same shape the CLI uses.
   */
  retryPolicy?: RetryPolicy;
  /** Wait for the response headers of one request; tests pass milliseconds. Default `API_HEADERS_TIMEOUT_MS`. */
  headersTimeoutMs?: number;
  /** Measured chars-per-token, owned by the CALLER like `history`. */
  calibration?: Calibration;
  /**
   * The prompt size, in tokens, past which this chat compacts at the start of
   * a turn even when the model's window is far larger (`compactionThresholds`).
   * Absent = the window's own threshold, as before. Set per agent in
   * `agent-engine.json`, and left out of a continuation (a resume, a nudge).
   */
  compactAtTokens?: number | null;
  /**
   * A line appended, as its own text block, to the person's message and to
   * every round of tool results: the last thing the model reads before it
   * writes. The chat passes the language here (`languageReminder`), because
   * the system prompt alone lost to long runs of English tool output.
   * Appended to the history and never removed, so each round's cached prefix
   * stays the next round's prefix. Absent = the rounds are what they were.
   */
  reminder?: string;
  /**
   * Messages the person wrote while this turn runs (`lib/turn-steer.ts`),
   * taken at each round boundary: after the tool results, before the next
   * model call. Each one joins the history as the person's words in the same
   * user message as the results. Absent = nobody can steer this turn.
   */
  takeSteer?: () => string[];
  /** What the person wrote in this chat (`personWordsOfThread`): a compaction quotes it. */
  personWords?: PersonWord[];
  /**
   * The session's delegation counter (`lib/delegation-policy.ts`), owned by
   * the CALLER like `calibration` so it spans turns. Fed the tool names and
   * the prompt size of every round; when it answers, its text joins that
   * round's results. Absent = no nudge.
   */
  delegation?: ReturnType<typeof createDelegationTracker>;
}

/** Puts `text` at the end of the last message when the person wrote it (the
 *  message a turn starts from); a history that ends otherwise is left alone. */
function appendReminder(history: AgentMessage[], text: string): void {
  const last = history[history.length - 1];
  if (!last || last.role !== "user") return;
  const block: Block = { type: "text", text };
  last.content = typeof last.content === "string"
    ? [{ type: "text", text: last.content }, block]
    : [...last.content, block];
}

/**
 * WHY THE API STOPPED, IN ITS OWN WORDS.
 *
 * `message_delta` can carry a `stop_details` next to the `stop_reason`, and on
 * a `refusal` it is the only place the reason exists: the body has zero
 * content blocks and zero output tokens. Measured on 2026-09-08, topic:06519a5d
 * — «This request was blocked as it seems to violate Anthropic's Terms of
 * Service restrictions on reverse engineering or duplicating model outputs.»
 * That sentence arrived on the wire, was parsed, and was thrown away, and what
 * the person saw instead was «Nessuna risposta» six turns in a row. allow-italian: quotes the notice the route writes
 */
interface StopDetails {
  type?: string;
  category?: string;
  explanation?: string;
}

/** Un giro solo: una richiesta, i suoi delta, i suoi blocchi. */
interface RoundResult {
  blocks: Block[];
  stopReason: string | null;
  /** The API's explanation for `stopReason`, when it sends one. */
  stopDetails: StopDetails | null;
  /**
   * `cacheWrite1h` e' la QUOTA di `cacheWrite` scritta con TTL a un'ora, che
   * costa 2x un token fresco invece di 1.25x. Sta nell'usage
   * (`cache_creation.ephemeral_1h_input_tokens`) e non si deduce dal tempo fra
   * le richieste: tariffare tutto a 1.25x sottostima il conto, e su una sessione
   * reale il 100% delle scritture era a un'ora. Sottoinsieme, non addendo.
   */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number };
}

/**
 * Una richiesta all'API, con il suo stream consumato fino in fondo.
 *
 * Ricostruisce i blocchi dai delta: l'API manda `content_block_start`, poi N
 * `content_block_delta`, poi `content_block_stop`, e i `tool_use` arrivano come
 * FRAMMENTI DI JSON da concatenare. Se si prova a fare `JSON.parse` di un
 * frammento si ottiene spazzatura, quindi si accumula e si parsa alla chiusura
 * del blocco.
 */
/**
 * The body of one round's request, and whether it needs the long-window beta.
 *
 * One builder for the loop and for the cache keep-alive (`pingPromptCache`):
 * the keep-alive only refreshes the cache if its prefix (tools, system,
 * thinking, messages) is byte for byte the one the loop sends.
 */
export function buildRoundRequest(opts: RoundRequestOptions): { body: Record<string, unknown>; longWindow: boolean } {
  // LA FINESTRA LUNGA E' UN HEADER, NON UN NOME.
  // `claude-opus-5[1m]` e' una convenzione nostra: all'API va il nome NUDO
  // piu' il beta `context-1m-2025-08-07`. Prima l'id partiva col suffisso e il
  // beta non c'era, quindi la finestra lunga sul nativo non esisteva - e chi la
  // sceglieva si portava dietro la CLI intera senza saperlo. Vedi long-window.ts.
  const { model: modelloApi, longWindow } = splitLongWindow(opts.model);

  // EFFORT AND THINKING ARE DECIDED PER MODEL, in `native-parity`: the 5
  // family takes `adaptive` plus `output_config.effort`, the old ones a
  // `budget_tokens`. The gate looks at the BARE id: `[1m]` is our suffix.
  //
  // The cap is decided after, because a legacy budget must fit under it (the
  // API refuses `budget_tokens >= max_tokens`): the cap rises, the budget does
  // not shrink. Cutting the reasoning to spare the cap would be choosing
  // silently for whoever moved the slider.
  const thinking = thinkingConfigFor(modelloApi, opts.effort);
  // Never above what the model takes: a user-set cap (up to 128k) on a 64k
  // model would be refused before the first token.
  const maxTokens = Math.min(modelMaxOutputTokens(modelloApi), Math.max(opts.maxTokens ?? DEFAULT_MAX_TOKENS, thinking.minMaxTokens));

  const body: Record<string, unknown> = {
    model: modelloApi,
    max_tokens: maxTokens,
    stream: true,
    messages: opts.history,
    // Il primo blocco di system È l'identità di Claude Code, e deve restare il
    // primo: il resto del prompt di sistema viene dopo, come fa la CLI.
    system: [
      { type: "text", text: CLAUDE_CODE_IDENTITY },
      ...(opts.system ? [{ type: "text", text: opts.system }] : []),
    ],
  };
  if (thinking.thinking) body.thinking = thinking.thinking;
  if (thinking.output_config) body.output_config = thinking.output_config;
  const tools = opts.tools?.() ?? CODING_TOOLS;
  if (tools.length > 0) body.tools = tools;

  // I BREAKPOINT DI CACHE, e qui pesano più che altrove. Un turno d'agente non
  // è una chiamata: sono N giri che rimandano OGNI VOLTA gli schemi dei tool, il
  // preambolo di sistema e tutta la conversazione fin lì. Senza marcare i
  // confini si ripaga quel prefisso a prezzo pieno a ogni giro invece di 0,1x —
  // su un agente che ne fa venti, è il grosso del conto.
  //
  // La funzione è la stessa che usa `claude.ts` (`prompt-cache.ts`) e non una
  // copia: i confini del prefisso Anthropic (`tools → system → messages`) sono
  // gli stessi per chiunque parli con quella API, e averne due versioni
  // significherebbe scoprire un domani che una delle due ha smesso di cachearlo.
  //
  // PRIMA SI PULISCE, ed è la differenza fra noi e `claude.ts`. Là la
  // conversazione si ricostruisce a ogni chiamata, quindi marcare l'ultimo
  // messaggio è un'operazione sola. Qui la storia è la STESSA e cresce a ogni
  // giro: il marker del giro precedente resta dov'è, ne arriva uno nuovo, e al
  // quinto giro l'API rifiuta tutto con «A maximum of 4 blocks with
  // cache_control may be provided. Found 5». Un turno che muore al quinto giro
  // per un'ottimizzazione di costo: il modo peggiore di risparmiare.
  stripMessageCacheMarks(opts.history);
  applyPromptCache(body as never, { mode: opts.cacheMode });
  return { body, longWindow };
}

/** What a request body is made of: the loop's options, or the keep-alive's copy of them. */
export type RoundRequestOptions = Pick<AgentTurnOptions, "model" | "effort" | "maxTokens" | "system" | "history" | "tools" | "cacheMode">;

function apiHeaders(token: string, longWindow: boolean, workspace?: string | null): Record<string, string> {
  return {
    ...workingDirectoryHeader(workspace),
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "anthropic-version": API_VERSION,
    "anthropic-beta": betaHeader(longWindow),
    "user-agent": claudeCliUserAgent(),
  };
}

/**
 * How long a round waits for the API's response headers before it drops the
 * socket and tries again on a new one.
 *
 * 90 s, not less: the headers of a streamed answer can wait for the prompt to
 * be read, and a long-window request with a cold cache takes tens of seconds
 * before the first byte. The one healthy wait beyond that is the account
 * engine parking our request while every account is capped: when the bound
 * fires the engine is asked once (`engineHoldUntil`), and a hold it logged
 * since the request was sent extends the wait on the same socket, once, to
 * that hold's end plus this same bound for its answer.
 */
export const API_HEADERS_TIMEOUT_MS = 90_000;

/** The line the keep-alive puts after the history. Nobody answers it: the request is dropped at `message_start`. */
const KEEP_ALIVE_PROMPT = "(prompt cache keep-alive, no answer needed)";

/** How long a keep-alive may take before it is dropped: it is a refresh, never worth a stuck socket. */
const KEEP_ALIVE_TIMEOUT_MS = 30_000;

/**
 * Reads a waiting session's prefix through the prompt cache, so the 5-minute
 * cache does not expire while the person reads the answer.
 *
 * The body is the loop's own (`buildRoundRequest`): the breakpoint lands on
 * the last message of the history, and one short user line follows it. The
 * API reads the prefix from the cache, which renews its lifetime, and caches
 * the turn's closing answer with it. The stream is dropped as soon as
 * `message_start` arrives, which already carries the usage, so the model
 * writes nothing anybody reads.
 *
 * The history is not touched: the builder moves the cache marks in place, so
 * it works on a copy of the messages and of their blocks.
 */
export async function pingPromptCache(
  opts: RoundRequestOptions,
  token: string,
  workspace?: string | null,
): Promise<{ input: number; cacheRead: number; cacheWrite: number }> {
  const history = opts.history.map((m) => ({
    ...m,
    content: Array.isArray(m.content) ? m.content.map((b) => ({ ...b })) : m.content,
  }));
  // The tools as the turn sent them: `runAgentTurn` defers the MCP schemas
  // behind `tool_search`, and a ping with them loaded is another prefix, a
  // cache write instead of a read. Callers pass the offered list, as the turn
  // receives it.
  const offered = opts.tools;
  const tools = () => withDeferredMcp(offered?.() ?? CODING_TOOLS, history);
  // max_tokens is not part of the cache key; a legacy thinking budget keeps
  // it above the budget, as the loop does.
  const { body, longWindow } = buildRoundRequest({ ...opts, history, tools, maxTokens: 1 });
  body.messages = [...history, { role: "user", content: KEEP_ALIVE_PROMPT }];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), KEEP_ALIVE_TIMEOUT_MS);
  try {
    const res = await fetch(anthropicMessagesUrl(), {
      method: "POST", headers: apiHeaders(token, longWindow, workspace), body: JSON.stringify(body), signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`keep-alive answered ${res.status} from ${new URL(anthropicMessagesUrl()).host}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("keep-alive stream ended before message_start");
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:") || !line.includes("message_start")) continue;
        const usage = (JSON.parse(line.slice(5)) as { message?: { usage?: Record<string, number> } }).message?.usage ?? {};
        return {
          input: usage.input_tokens ?? 0,
          cacheRead: usage.cache_read_input_tokens ?? 0,
          cacheWrite: usage.cache_creation_input_tokens ?? 0,
        };
      }
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/**
 * One 1-token request on `model` with the loop's own headers and body, the
 * proof a model answers on this account before saved choices move to it
 * (`services/model-follow.ts`): a model the API lists can still be refused,
 * Sonnet 5.5 answered 400 in September until the user-agent followed the CLI.
 * Returns the HTTP status, 0 when there is no token or no answer.
 */
export async function probeModel(model: string, timeoutMs = 30_000): Promise<number> {
  const token = await getAccessToken().catch(() => null);
  if (!token) return 0;
  const { body, longWindow } = buildRoundRequest({ model, history: [{ role: "user", content: "ping" }], maxTokens: 1 });
  try {
    const res = await fetch(anthropicMessagesUrl(), {
      method: "POST", headers: apiHeaders(token, longWindow), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  } catch {
    return 0;
  }
}

async function streamOnce(
  token: string,
  opts: AgentTurnOptions,
  handler: StreamHandler,
): Promise<RoundResult> {
  const { body, longWindow } = buildRoundRequest(opts);
  let res: Response;
  // MSEL-11: the address Claude Code would use (base-url.ts).
  const apiUrl = anthropicMessagesUrl();
  // A CEILING ON THE WAIT FOR HEADERS, apart from the person's Stop.
  // On 2026-11-11 at 23:07 a turn sat 40 minutes on a socket in SYN_SENT
  // towards Switchboard (which answered everyone else in 0.6 s): the fetch had
  // no limit but `opts.signal`, and the route kept extending its deadlines
  // because the turn's process was alive. This timer firing is a transport
  // failure that `retryRound` retries on a new socket; it never touches
  // `opts.signal`, so it can never read as a Stop.
  const headersTimeoutMs = opts.headersTimeoutMs ?? API_HEADERS_TIMEOUT_MS;
  const headersCut = new AbortController();
  const headersWaitStartedAt = Date.now();
  let headersSettled = false;
  const cut = () => { if (!headersSettled) headersCut.abort(); };
  // Asked once: the engine names no request in its holds, so asking again would
  // let other requests' later holds stretch this wait without end.
  const onHeadersTimer = () => {
    if (headersSettled) return;
    void engineHoldUntil(headersWaitStartedAt).then((until) => {
      if (headersSettled) return;
      const left = until + headersTimeoutMs - Date.now();
      if (until <= 0 || left <= 0) { headersCut.abort(); return; }
      console.warn(
        `[native] no response headers from ${apiUrl} after ${Date.now() - headersWaitStartedAt}ms: the account engine holds`
        + ` requests until ${new Date(until).toISOString()} (session_key=${opts.sessionId ?? "unknown"}): waiting on the same socket`,
      );
      headersTimer = setTimeout(cut, left);
    }, cut);
  };
  let headersTimer = setTimeout(onHeadersTimer, headersTimeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, headersCut.signal]) : headersCut.signal;
  try {
    res = await fetch(apiUrl, {
      method: "POST",
      headers: apiHeaders(token, longWindow, opts.toolContext.workspace),
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // Stop wins over the timer: when both fired, it is a cancellation.
    if (headersCut.signal.aborted && !opts.signal?.aborted) {
      const waitedMs = Date.now() - headersWaitStartedAt;
      console.warn(
        `[native] no response headers from ${apiUrl} within ${waitedMs}ms`
        + ` (session_key=${opts.sessionId ?? "unknown"}): dropping the socket and retrying`,
      );
      throw new ApiHeadersTimeoutError(
        `API did not answer at ${apiUrl}: no response headers within ${Math.round(waitedMs / 1000)}s`,
      );
    }
    // No status, no event: the connection itself failed. Nothing has been
    // emitted yet, so `streamWithRetry` may simply try again (unless the
    // failure is our own abort, which it checks first).
    throw new ApiTransportError(
      `API unreachable at ${apiUrl}: ${err instanceof Error ? err.message : String(err)}`, false, err,
    );
  } finally {
    // Headers arrived (or the fetch failed): from here on only `opts.signal`
    // governs the body, so a long round is never cut by this timer.
    headersSettled = true;
    clearTimeout(headersTimer);
  }

  if (!res.ok) {
    const answeredAt = Date.now();
    const detail = await res.text().catch(() => "");
    // Host only (never the token): tells whether the account proxy answered.
    console.warn(`[native] API ${res.status} from ${new URL(apiUrl).host}: ${detail.slice(0, 200)}`);
    // The engine held a request to the end of its hold and said 429: no
    // account freed up (it logs `cap-exhausted` in the same tick). Trying
    // again would park the next attempt for another hold, up to the policy's
    // 28 of them; the call stops here, in its words. Any other 429 is a
    // passing limit upstream and is retried as usual.
    if (res.status === 429) {
      if (await engineJustGaveUp(headersWaitStartedAt, answeredAt)) {
        throw new Error(`The account engine held this request ${Math.round((Date.now() - headersWaitStartedAt) / 1000)}s and no account freed up: ${detail.slice(0, 300)}`);
      }
    }
    // `spiegaErrore` translates ONLY the long-window 400, which otherwise lands
    // mid-turn as an English sentence with no way out. Everything else passes
    // as it came: see long-window.ts. The status and the `retry-after` travel
    // with the error, because the decision to try again is taken upstream.
    throw new ApiHttpError(
      spiegaErrore(res.status, detail, opts.model),
      res.status,
      parseRetryAfter(res.headers.get("retry-after")),
      detail,
    );
  }
  if (!res.body) throw new ApiTransportError("API answered 200 with an empty body", false);

  const blocks: Block[] = [];
  const partialJson = new Map<number, string>();
  /** Per streaming tool block: when its primary argument was last looked at, and what went out. */
  const partialArgs = new Map<number, { at: number; value?: Record<string, string | number> }>();
  /** Indexes of the reasoning blocks announced and not closed yet, to close the right one. */
  const openThinking = new Set<number>();
  /**
   * Per text block: how many of its characters the handler has been given.
   *
   * THE HANDLER IS THE ONLY DOOR TO THE ROW. The chat route writes what
   * `onTextDelta` hands it and nothing else, while the round's `blocks` go to
   * the history. Text that reached a block by any way other than a
   * `text_delta` (a `content_block_start` that already carries it) went to the
   * history and never to the row: the model had answered, the chat showed an
   * empty message after the tools (card b0fb391e). Every text block is
   * therefore delivered whole, at its start, on every delta and at its stop.
   */
  const deliveredText = new Map<number, number>();
  const deliverText = (index: number) => {
    const block = blocks[index];
    if (block?.type !== "text") return;
    const text = block.text ?? "";
    const sent = deliveredText.get(index) ?? 0;
    if (text.length <= sent) return;
    deliveredText.set(index, text.length);
    handler.onTextDelta(text.slice(sent), currentText(blocks));
  };
  let stopReason: string | null = null;
  let stopDetails: StopDetails | null = null;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  // Has anything reached the handler yet? Decides whether a failure from here
  // on can be retried (nothing shown: yes) or must be reported (a replay would
  // show the same text twice). See `ApiStreamError.emitted`.
  let emitted = false;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      // SSE: eventi separati da riga vuota, a noi serve solo `data:`.
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let ev: any;
        try { ev = JSON.parse(payload); } catch { continue; }

        switch (ev.type) {
          case "message_start":
            usage.input += ev.message?.usage?.input_tokens ?? 0;
            usage.cacheRead += ev.message?.usage?.cache_read_input_tokens ?? 0;
            usage.cacheWrite += ev.message?.usage?.cache_creation_input_tokens ?? 0;
            usage.cacheWrite1h += ev.message?.usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
            break;

          case "content_block_start": {
            emitted = true;
            const b = ev.content_block ?? {};
            // L'impalcatura va SOLO dove serve accumulare. Metterla su ogni
            // blocco significa appiccicare `text: ""` e `input: {}` anche a un
            // `thinking`, e l'API rifiuta la richiesta al giro dopo:
            // `messages.N.content.0.thinking.text: Extra inputs are not
            // permitted`. Misurato il 19/08/2026 su OTTO topic in una volta, il
            // minuto dopo che il catalogo ha smesso di declassare a un modello
            // che i blocchi di pensiero non li produceva.
            blocks[ev.index] =
              b.type === "text"
                ? { ...b, text: b.text ?? "" }
                : b.type === "tool_use"
                  ? { ...b, input: b.input ?? {} }
                  : { ...b };
            if (b.type === "tool_use") {
              partialJson.set(ev.index, "");
              handler.onToolStart(b.id, b.name, {});
            }
            deliverText(ev.index);
            break;
          }

          case "content_block_delta": {
            const d = ev.delta ?? {};
            const block = blocks[ev.index];
            if (d.type === "text_delta") {
              if (block) {
                block.text = (block.text ?? "") + d.text;
                deliverText(ev.index);
              } else handler.onTextDelta(d.text, currentText(blocks));
            } else if (d.type === "thinking_delta") {
              if (block) block.thinking = (block.thinking ?? "") + d.thinking;
              // The sign the client reserves the reasoning row on, with the FIRST
              // text: a block with none has no row to keep (card 40ea050c).
              if (d.thinking && !openThinking.has(ev.index)) { openThinking.add(ev.index); handler.onThinkingStart?.(); }
              handler.onThinkingDelta?.(d.thinking);
            } else if (d.type === "signature_delta") {
              // Senza firma il pensiero non torna indietro: l'API la pretende
              // per verificare che il blocco sia suo e non riscritto.
              if (block) block.signature = (block.signature ?? "") + d.signature;
            } else if (d.type === "input_json_delta") {
              // I frammenti si CONCATENANO: parsarli singolarmente è l'errore
              // classico su questo stream.
              partialJson.set(ev.index, (partialJson.get(ev.index) ?? "") + d.partial_json);
              // A BYTE ARRIVING IS A SIGN OF LIFE, and it has to be said out
              // loud. Writing the argument of a `write_file` that holds a whole
              // document takes minutes during which nothing else is emitted:
              // silent here, the route's watchdog would count that as a dead
              // stream the moment it stops suspending itself on a tool that has
              // only been ANNOUNCED. The turn is alive; the call has not started.
              if (block?.id) handler.onToolActivity?.(block.id);
              // THE COMMAND SHOWS WHILE IT IS WRITTEN, the way the CLI path
              // does it (`claude-code.ts`): every 50 ms at most, the primary
              // argument so far goes out as a PARTIAL update. Without it the
              // row read `Shell` and an empty `$ ` until `content_block_stop`:
              // 22 calls out of 62 in twenty minutes of live sampling
              // (2026-10-04), up to 36.9 s. Open values count here: a heredoc
              // is ONE value, and its closing quote is the end of the call.
              if (block?.id) {
                const now = Date.now();
                const seen = partialArgs.get(ev.index);
                if (!seen || now - seen.at >= partialArgsEvery(partialArgsLength(seen.value))) {
                  const args = extractPartialToolArgs(String(block.name ?? ""), partialJson.get(ev.index)!);
                  partialArgs.set(ev.index, { at: now, value: args ?? seen?.value });
                  if (args && !samePartialArgs(seen?.value, args)) {
                    handler.onToolArgsUpdate?.(block.id, args, { partial: true });
                  }
                }
              }
            }
            break;
          }

          case "content_block_stop": {
            if (openThinking.delete(ev.index)) handler.onThinkingEnd?.();
            deliverText(ev.index);
            const raw = partialJson.get(ev.index);
            if (raw !== undefined && blocks[ev.index]) {
              // TRUNCATED ARGUMENTS ARE REPORTED, NOT FAKED INTO AN EMPTY OBJECT.
              //
              // This `catch` silently replaced an incomplete JSON with `{}`, and the
              // defect measured on 2026-08-28 (topic:4c935add, three times out of
              // three) runs right through here: the model was writing a whole
              // document inside the argument of a `write_file`, blew through the
              // output cap halfway into the JSON, and the call was left in the
              // database with `args: {}` and a green tick. A tool with no arguments
              // does not exist: saying so in the log is the only way for the next
              // occurrence to be visible instead of reconstructed from the wreckage.
              try { blocks[ev.index]!.input = raw ? JSON.parse(raw) : {}; }
              catch {
                console.warn(
                  `[agent-loop] argomenti troncati per il tool ${blocks[ev.index]!.name ?? "?"} `
                  + `(${raw.length} byte non leggibili): il giro e' stato tagliato a meta' della chiamata`,
                );
                blocks[ev.index]!.input = {};
                blocks[ev.index]!.inputTruncated = true;
              }
              partialJson.delete(ev.index);
              partialArgs.delete(ev.index);
              const b = blocks[ev.index]!;
              handler.onToolArgsUpdate?.(b.id!, b.input as any);
            }
            break;
          }

          case "message_delta":
            stopReason = ev.delta?.stop_reason ?? stopReason;
            // The explanation travels HERE and nowhere else: dropping it is
            // what made the refusal indistinguishable from an empty turn.
            if (ev.delta?.stop_details) stopDetails = ev.delta.stop_details as StopDetails;
            usage.output += ev.usage?.output_tokens ?? 0;
            break;

          case "error":
            // A 529 does not always come as a status: the API can answer 200
            // and put `overloaded_error` in the body as the first event. That is
            // exactly what killed topic:9cb7c969 on 2026-09-03, 43ms after Enter.
            throw new ApiStreamError(
              `stream error: ${JSON.stringify(ev.error).slice(0, 200)}`,
              String(ev.error?.type ?? "unknown"),
              emitted,
            );
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiStreamError) throw err;
    // The body broke while we were reading it: a transport failure, retryable
    // only if the user has not seen any of this round yet.
    throw new ApiTransportError(
      `stream dropped: ${err instanceof Error ? err.message : String(err)}`, emitted, err,
    );
  }

  // A stream that ended without closing a text block still owes its text.
  blocks.forEach((_, index) => deliverText(index));
  return { blocks: blocks.filter(Boolean), stopReason, stopDetails, usage };
}

function currentText(blocks: Block[]): string {
  return blocks.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("");
}

/**
 * Toglie i breakpoint di cache lasciati dai giri precedenti.
 *
 * Ne resta uno solo, quello che `applyPromptCache` rimetterà sull'ultimo
 * messaggio: il prefisso cachato è comunque tutto ciò che viene prima, quindi
 * non si perde niente in risparmio e si resta sotto il tetto di quattro.
 */
function stripMessageCacheMarks(messages: AgentMessage[]): void {
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b && typeof b === "object" && "cache_control" in b) {
        delete (b as Record<string, unknown>).cache_control;
      }
    }
  }
}

/**
 * Ripulisce i blocchi prima di rimandarli all'API.
 *
 * Serve perché durante lo streaming li COSTRUIAMO noi, e per farlo li
 * inizializziamo con i campi che dovranno avere: un blocco `text` nasce con
 * `input: {}` accanto, un `tool_use` con `text: ""`. Sono impalcature nostre, e
 * l'API le rifiuta con «Extra inputs are not permitted» al giro successivo —
 * cioè non al primo turno, ma appena l'agente usa un tool e la storia torna
 * indietro. Un errore che compare solo nel caso interessante.
 *
 * Si manda a ogni tipo di blocco esattamente ciò che quel tipo ammette.
 */
/**
 * The loop's own tally, in the shape every consumer downstream already speaks.
 *
 * `inputTokens` IS THE WHOLE PROMPT, cache included, and that is the contract
 * of the column it ends up in.
 *
 * The API reports `input_tokens` as the FRESH share only: cache reads and cache
 * writes are counted apart. Handing that number over as-is looks harmless and
 * is not, because `messages.usage_prompt_tokens` means the opposite everywhere
 * else in this repo (see `partsFromMessage` in shared/token-cost.ts, which
 * SUBTRACTS the cache read from it, and the note on top of profile-stats.ts).
 * Measured on the live database: 1448 rows out of 1448 written by the CLI
 * runtime satisfy `usage_prompt_tokens >= cache_read_tokens`, against 0 out of
 * 6 written by this one. On a real turn it was 14 instead of 234564, so the
 * billable share came out as `max(0, 14 - 230541)` = zero and the whole turn
 * vanished from the profile and the person stats.
 *
 * The price was never wrong: `splitPromptTokens` rebuilds the fresh share by
 * subtracting the cache columns, which are reported separately and correctly.
 * Only this column was, and only for this runtime.
 *
 * `cacheCreation1h` is a SUBSET of `cacheCreation`, not an addend: it is the
 * share written with a one-hour TTL, which costs 2x a fresh token instead of
 * 1.25x. Adding them would bill that share twice. `cacheWrite1h` is therefore
 * NOT summed into the total below either, for the same reason.
 */
export function toProviderUsage(
  total: RoundResult["usage"],
): Required<Pick<ProviderUsage, "inputTokens" | "outputTokens" | "cacheRead" | "cacheCreation" | "cacheCreation1h">> {
  return {
    inputTokens: total.input + total.cacheRead + total.cacheWrite,
    outputTokens: total.output,
    cacheRead: total.cacheRead,
    cacheCreation: total.cacheWrite,
    cacheCreation1h: total.cacheWrite1h,
  };
}

/** Machine-readable round usage, kept separate from the turn total for audits. */
export function formatNativeRoundLog(args: {
  at: string;
  sessionId?: string;
  round: number;
  usage: RoundResult["usage"];
  compacted: boolean;
}): string {
  const { usage } = args;
  return `[native] round: at=${args.at} session_key=${args.sessionId ?? "unknown"} round=${args.round} `
    + `input=${usage.input} cache_read=${usage.cacheRead} cache_write=${usage.cacheWrite} `
    + `output=${usage.output} compacted=${args.compacted ? "yes" : "no"}`;
}

export function forApi(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    switch (b.type) {
      case "text":
        return { type: "text", text: b.text ?? "" };
      case "tool_use":
        return { type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} };
      case "thinking":
        // Il pensiero torna indietro INTERO — firma compresa, perche' senza
        // firma l'API lo rifiuta — ma SOLO con i campi che quel tipo ammette.
        // «Intero» non vuol dire «cosi' com'e'»: il blocco che abbiamo in mano
        // e' quello che abbiamo costruito noi durante lo streaming, e prima di
        // questa riga si portava dietro la nostra impalcatura.
        return { type: "thinking", thinking: b.thinking ?? "", ...(b.signature ? { signature: b.signature } : {}) };
      case "redacted_thinking":
        // Cifrato dall'API: si rimanda il corpo e nient'altro.
        return { type: "redacted_thinking", data: b.data };
      default:
        return b;
    }
  });
}

/**
 * HOW A ROUND THAT DID NOT ASK FOR TOOLS ENDED.
 *
 * The rule that matters is the second one, and it was missing. `stop_reason`
 * was read for `max_tokens` and NOTHING else: every other value, `null`
 * included, came out as `{end: "end_turn"}` - a natural end, no notice, no
 * retry. And `null` is precisely the value you get when the SSE body ends
 * without a `message_delta`, that is when the stream dies halfway through.
 *
 * The tell is the one already written for a truncated call: a round that
 * carries `tool_use` blocks and did NOT close with `tool_use` was INTERRUPTED
 * while the model was writing the call. Whatever the reason. A healthy turn
 * closes with `end_turn` and no `tool_use` block, so this never touches it.
 *
 * `max_tokens` keeps its own end even with tool blocks: the output cap cut it,
 * which is a different (and honest) sentence. `runAgentTurn` resumes it a capped
 * number of times (`MAX_TOKENS_RETRIES`) before this end is reported.
 */
/** Esportata per il test: e' la funzione che decide il verdetto di un giro, e
 *  il difetto del 21/09 (un rifiuto senza `cause`, quindi senza banner) viveva
 *  esattamente in uno dei suoi rami. */
export function roundEnd(
  stopReason: string | null,
  toolUseCount: number,
  blockCount: number,
  stopDetails: StopDetails | null,
): TurnEndInfo {
  if (stopReason === "max_tokens") return { end: "max_tokens" };
  // A REFUSAL IS AN ANSWER, and it used to leave through the door marked
  // "finished naturally".
  //
  // The API answers 200, sets `stop_reason: "refusal"`, sends zero content
  // blocks and zero output tokens, and puts the reason in `stop_details`. Every
  // value other than `max_tokens` fell through to `end_turn` here, so the turn
  // was declared a natural end with nothing in it, and the route stamped the
  // generic «no answer» notice on the row. Measured on topic:06519a5d: six
  // turns in a row over two days, each one billed 98k-113k prompt tokens for
  // zero output, and not one line in the log saying the word refusal. The
  // conversation could not heal by itself either — the same history goes back
  // up every time — so the person kept pressing Retry against a verdict nobody
  // had told them about. allow-italian: quotes the notice the route writes
  //
  // `refusal` is already a `TurnEnd` the rest of the system understands:
  // `consumesAttempt` returns false for it (retrying an identical request buys
  // the identical refusal) and `describeTurnEnd` has its sentence.
  if (stopReason === "refusal") {
    // THE CAUSE TRAVELS WITH THE VERDICT, or the verdict doesn't show.
    //
    // `end` says WHAT happened, `cause` says WHO closed the turn, and it's
    // `cause` that the banner above the composer renders and that
    // `stream:end` puts on the wire (both ignore an `error` block that
    // lacks it). Without it, the refusal stayed a block at the bottom of the
    // bubble: on topic:a5c4a915, on 21/09, the 19th out of 19 under a stack
    // of tool calls, and the chat looked "stuck with no feedback".
    return { end: "refusal", cause: "refusal", detail: refusalDetail(stopDetails) };
  }
  if (toolUseCount > 0) {
    const detail =
      `il giro portava ${toolUseCount} chiamata/e a strumenti ma si e' chiuso con `
      + `stop_reason=${stopReason ?? "null"}: lo stream si e' interrotto mentre il modello `
      + `scriveva la chiamata, il turno non e' finito da solo`;
    return { end: "error", cause: "provider-error", detail };
  }
  // NOT ONE BLOCK CAME BACK. A round that produced nothing at all is only a
  // natural end if the model said so: `null` is what the stream leaves behind
  // when the body ends before `message_delta`, and calling that `end_turn`
  // hides a dead stream behind a full stop. `end_turn` with no blocks keeps its
  // old road — there the notice with its Retry button is the right answer.
  if (blockCount === 0 && stopReason !== "end_turn") {
    return {
      end: "error",
      cause: "provider-error",
      detail: `il giro si e' chiuso con stop_reason=${stopReason ?? "null"} senza produrre nemmeno un blocco`,
    };
  }
  return { end: "end_turn" };
}

/**
 * The refusal in one line: the API's own explanation when it sent one, its
 * category when that is all there is.
 *
 * Nothing is invented. A refusal with no reason attached is still worth saying
 * out loud, because the alternative — the one this replaces — was saying
 * nothing at all.
 */
function refusalDetail(details: StopDetails | null): string {
  const explanation = details?.explanation?.trim();
  if (explanation) return explanation;
  const category = details?.category?.trim();
  return category
    ? `rifiuto dell'API (${category}), senza spiegazione`
    : "rifiuto dell'API, senza spiegazione";
}

/**
 * The `tool_result.content` an API-bound message carries for one tool call.
 *
 * EVERY RESULT IS CLIPPED HERE, whichever family produced it (machine, Topics,
 * MCP): one place, one budget. The UI above gets the whole output; what enters
 * the history is head and tail with a notice on how to read the rest. Without
 * this, two big reads in one round could push a 200k window past its limit on
 * their own, and the resulting 400 sat in the session for good. The same clip,
 * tighter, is what the compaction applies to the tail when everything else has
 * failed.
 *
 * AN IMAGE NEVER GOES THROUGH `clipToolResult`: that function slices a string
 * by character count, and slicing base64 produces bytes that no longer decode
 * to anything. Only the text half of an image result is clipped; the image
 * blocks ride along untouched.
 *
 * EVERY IMAGE GOES THROUGH `normalizeImage` HERE, and only here: this is the
 * one seam shared by `read_file`, an inline screenshot and an MCP server's
 * answer, whatever `mediaType` each of them thought it was sending. The real
 * format and size come from the bytes themselves, resized/recompressed under
 * a byte cap so a multi-megabyte screenshot cannot blow the request body into
 * a 413 — see `image-normalize.ts`. An image that cannot be made safe (over
 * the caps with no `sips` on this OS, an SVG, an undecodable format) becomes
 * TEXT naming the problem, by the label its tool gave it,
 * instead of a block the API is going to reject, which would otherwise repeat
 * on every following turn since the history never changes on its own.
 */
export async function toolResultContent(out: ToolResult): Promise<string | Block[]> {
  // References only: the API refuses a `tool_reference` next to a text block.
  if (out.references?.length) {
    return out.references.map((name): Block => ({ type: "tool_reference", tool_name: name }));
  }
  const images = out.images;
  if (!images || images.length === 0) return clipToolResult(out.content, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS);

  const blocks: Block[] = [];
  const notes: string[] = [];
  for (const img of images) {
    const outcome = await normalizeImage(Buffer.from(img.data, "base64"), img.label);
    if (outcome.kind === "image") {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: outcome.image.mediaType, data: outcome.image.data },
      } as Block);
    } else {
      notes.push(outcome.text);
    }
  }
  // The notes are clipped with the caption, under the same budget: an SVG's
  // note carries its whole markup.
  const text = clipToolResult(
    notes.length > 0 ? `${out.content}\n\n${notes.join("\n")}` : out.content,
    RESULT_HEAD_CHARS, RESULT_TAIL_CHARS,
  );
  if (blocks.length === 0) return text;
  return [{ type: "text", text }, ...blocks] as Block[];
}

/**
 * Il turno completo: gira finché il modello non ha più tool da chiedere.
 *
 * IL CICLO È IL PUNTO. `stop_reason: "tool_use"` significa «ho chiesto degli
 * strumenti, dammi i risultati e continuo»; qualunque altra cosa è la fine del
 * turno. Ogni giro aggiunge DUE messaggi alla storia — la richiesta
 * dell'assistente e i risultati come messaggio utente — ed è così che il
 * modello vede cosa è successo.
 *
 * I TOOL SI ESEGUONO IN SERIE, di proposito. In parallelo sarebbe più veloce,
 * ma due `edit_file` sullo stesso file che partono insieme si sovrascrivono: la
 * velocità non vale una modifica persa.
 */
export async function runAgentTurn(
  opts: AgentTurnOptions,
  handler: StreamHandler,
): Promise<{ turnEnd: TurnEndInfo; text: string; usage: RoundResult["usage"] }> {
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  let token: string | null;
  try {
    token = await getAccessToken();
  } catch (err) {
    // `getAccessToken` throws (it does not return null) when the token is past
    // its margin and the renewal itself fails — an expired or revoked refresh
    // token, not a transient one: the mid-turn 401 path already gives a clear
    // sentence (`retry.ts`), this is its sibling for a turn that cannot even
    // start. Without this, the raw `OAUTH_REFRESH_FAILED` text reached the
    // chat instead of telling the person what to do.
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof AllAccountsExhaustedError) {
      handler.onError(detail);
      return { turnEnd: { end: "error", cause: "rate-limit", detail }, text: "", usage: zeroUsage };
    }
    const msg = `sessione Claude scaduta: ${detail}. Fai \`claude\` → /login, poi riprova`;
    handler.onError(msg);
    return { turnEnd: { end: "error", cause: "provider-error", detail: msg }, text: "", usage: zeroUsage };
  }
  if (!token) {
    const msg = "nessuna credenziale Claude: fai `claude` → /login una volta, poi riprova";
    handler.onError(msg);
    return { turnEnd: { end: "error", cause: "provider-error", detail: msg }, text: "", usage: zeroUsage };
  }

  // MCP schemas go deferred and load on request (`tool-deferral.ts`). Wrapped
  // here, once, so the request body and the context estimate see the same
  // list; `tool_search` searches what the caller offered.
  const offeredTools = opts.tools;
  opts = { ...opts, tools: () => withDeferredMcp(offeredTools?.() ?? CODING_TOOLS, opts.history) };

  // Mutable on purpose: a 401 mid-turn renews the token, and every round after
  // that must carry the new one.
  const auth = { token };
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  let finalText = "";
  // The caller's calibration when it keeps one (it survives across turns),
  // turn-local otherwise; the recovery count is per TURN, not per round.
  const calibration = opts.calibration ?? { charsPerToken: DEFAULT_CHARS_PER_TOKEN, calibrated: false };
  const recovery: { attempts: number; imagesStripped?: boolean } = { attempts: 0 };
  if (opts.reminder) appendReminder(opts.history, opts.reminder);
  // A `session-start` hook speaks once, on the first turn of a session (HOOKS-06).
  if (opts.hooks?.declares?.("session-start") && !opts.history.some((m) => m.role === "assistant")) {
    const start = await opts.hooks.run("session-start", {
      hook_event_name: "session-start",
      session_id: opts.sessionId ?? "",
      cwd: opts.toolContext.workspace,
    });
    if (start.ok && start.additionalContext) appendReminder(opts.history, start.additionalContext);
  }

  // What THIS turn may `rm` beyond the generic `/tmp` exception (RT-07): its
  // scratch folder plus what it creates, grown below and read by the NEXT `decide`.
  const turnCreatedPaths = new Set<string>();
  const turnScope: TurnScope = { tempDir: turnTempDir(randomUUID()), createdPaths: turnCreatedPaths, productionRoot: PRODUCTION_CHECKOUT_ROOT, worktreeRoot: worktreeRootDir(),
    deletableFolders: splitErasableFolders(getAppSettings().agentDeletableFolders) };
  let compactedForNextRequest = false;
  let maxTokensRetries = 0;
  // Prose of rounds cut by the cap and resumed: the final text is all of it, not the last piece.
  let resumedText = "";

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (opts.signal?.aborted) {
      // THIS EXIT SPEAKS TOO.
      //
      // It used to just `return`: no `onDone`, no `onError`, no `onAborted`.
      // Whoever listens — `routes/chat.ts` — finalizes the turn ONLY from
      // one of those three, so on this branch the SSE stream stayed open on
      // an already-dead turn, and a watchdog arrived minutes later to close
      // it, with its wrong explanation ("the provider isn't responding").
      // A silent exit from a loop is a broken promise to whoever is waiting.
      //
      // The cause is read from the signal. If whoever cancelled didn't
      // declare it, it does NOT get invented: the turn stays `cancelled`
      // with no cause, and downstream `cancelledNotice` still writes a
      // banner on that branch. Guessing "user" is precisely what made the
      // explanation disappear.
      const causa = stopCauseFromSignal(opts.signal);
      const end: TurnEndInfo = causa ? { end: "cancelled", cause: causa } : { end: "cancelled" };
      handler.onAborted?.({ result: finalText, turnEnd: end, usage: toProviderUsage(total) });
      return { turnEnd: end, text: finalText, usage: total };
    }

    // Compacted BEFORE asking, never after a 400: by then the turn is dead.
    let compactedThisRound: boolean = compactedForNextRequest;
    compactedForNextRequest = false;
    const windowTokens = windowFor(opts.model);
    const overheadChars = overheadCharsFor(opts, CLAUDE_CODE_IDENTITY);
    // Runs on EVERY round, independently of the token-window compaction below:
    // a request body can blow past the API's byte ceiling (413) long before
    // the token window is anywhere near full. See `enforceImageHistoryBudget`.
    const budgeted = enforceImageHistoryBudget(opts.history);
    if (budgeted !== opts.history) { opts.history.length = 0; opts.history.push(...budgeted); }
    // The agent's ceiling is checked when the turn STARTS, never mid-turn.
    // The provider leaves it out of a continuation (a resume, a nudge), so at
    // round 0 the turn's request is the last message, inside the tail that
    // compaction never cuts. Later in a tool-heavy turn the tail is the turn's
    // own work, the ceiling's target sits under it, and every round would
    // compact again, rewriting the cache and eventually cutting the request
    // itself (review of PR #1779, reproduced). Mid-turn the window guards.
    compactedThisRound = compactIfNeeded({
      history: opts.history, windowTokens, overheadChars, calibration,
      capTokens: i === 0 ? opts.compactAtTokens : undefined,
      personWords: opts.personWords,
      sessionId: opts.sessionId, handler,
    }) || compactedThisRound;

    // Taken BEFORE the request: with the count the API reports, they give the
    // real ratio. Afterwards the history has changed.
    const sentChars = estimateChars(opts.history, overheadChars);

    // One round, tried again when the failure is the API's and not ours: the
    // policy and the loop live in retry.ts, this is the only call site.
    let round: RoundResult;
    try {
      round = await retryRound((token) => {
        opts.onRequestStart?.();
        return streamOnce(token, opts, handler);
      }, {
        auth,
        policy: opts.retryPolicy ?? DEFAULT_RETRY_POLICY,
        signal: opts.signal,
        renewToken: recoverAfter401,
        onRetry: (info) => handler.onRetry?.(info),
        onSaturated: () => saturationHold(auth.token),
        onAccountExhausted: switchAccountAfterExhaustion,
      });
      // The API answered: an outage hold is over, as when a claude-code child
      // streams (`claude/api-outage.ts`); it walls this runtime's chats too.
      liftApiDownHold();
      // The API took a round while a hold was in force: re-read the windows
      // and lift the hold if none is spent any more (not on the bare success:
      // at the edge of a window small requests pass and large ones do not).
      if (providerHold()) void releaseHoldIfFreed(auth.token);
    } catch (err) {
      let recoveredByCompaction = false;
      try {
        // A full context is a measurement, not a failure: it recompacts and
        // returns, or rethrows what it cannot resolve. See `context-window.ts`.
        recoverFromFullContext(err, {
          history: opts.history, windowTokens, overheadChars, sentChars, calibration, sessionId: opts.sessionId,
          personWords: opts.personWords,
          state: recovery, aborted: opts.signal?.aborted === true, handler,
        });
        recoveredByCompaction = true;
      } catch (err2) {
        // Not a full context: maybe an oversized or mislabelled image (413, or
        // a 400 naming one) that `recoverFromFullContext` rightly did not
        // touch. One more chance before the error reaches the caller.
        recoverFromImageFailure(err2, {
          history: opts.history, state: recovery, aborted: opts.signal?.aborted === true, handler,
        });
      }
      compactedForNextRequest = compactedThisRound || recoveredByCompaction;
      i--; // the same round, with a lightened history
      continue;
    }
    total.input += round.usage.input;
    total.output += round.usage.output;
    total.cacheRead += round.usage.cacheRead;
    total.cacheWrite += round.usage.cacheWrite;
    // Mancava, e nessuno lo vedeva perché il totale è giusto su tutto il resto:
    // la quota a TTL un'ora arrivava sempre zero, cioè la parte di scrittura di
    // cache che costa 2x veniva tariffata 1.25x.
    total.cacheWrite1h += round.usage.cacheWrite1h;

    calibrateFrom(calibration, sentChars, round.usage, opts.history);
    if (opts.sessionId) {
      console.log(formatNativeRoundLog({
        at: new Date().toISOString(),
        sessionId: opts.sessionId,
        round: i + 1,
        usage: round.usage,
        compacted: compactedThisRound,
      }));
    }
    // Il giro è finito: il suo costo va depositato ADESSO, non a fine turno.
    // Il `try` c'è perché è telemetria: un registro che esplode non deve
    // portarsi via il turno.
    try { opts.onRoundUsage?.(round.usage); } catch { /* la misura non ferma il lavoro */ }

    // La risposta entra nella storia PRIMA dei risultati: l'ordine è parte del
    // protocollo, e invertirlo fa rifiutare la richiesta successiva.
    opts.history.push({ role: "assistant", content: forApi(round.blocks) });

    // LA PROSA DI QUESTO GIRO SI TIENE, non solo quella dell'ultimo.
    //
    // `finalText` si popolava SOLO sul ramo che chiude il turno, quindi un
    // turno interrotto a metà tornava al chiamante con testo VUOTO — anche
    // quando il modello aveva già scritto delle frasi nei giri precedenti. In
    // un turno agentico è la norma: si spiega cosa si sta per fare, si chiama
    // un tool, si continua. Su un'uscita anticipata (abort, tetto dei giri)
    // quel testo era l'unica cosa da mostrare sotto il cartello, e si perdeva.
    //
    // Si TIENE solo se questo giro ha prodotto prosa: un giro di soli tool non
    // deve cancellare quello che era stato detto prima.
    const prosaDelGiro = currentText(round.blocks);
    if (prosaDelGiro.trim()) finalText = prosaDelGiro;

    const toolUses = round.blocks.filter((b) => b.type === "tool_use");
    if (round.stopReason === "max_tokens" && maxTokensRetries < MAX_TOKENS_RETRIES) {
      // THE OUTPUT CAP CUT THE ROUND: RESUME, THE WAY CLAUDE CODE DOES.
      // A cut inside a tool call leaves arguments nobody can run, and an
      // assistant turn with a `tool_use` and no result is refused by the API:
      // that round is dropped and asked again with a higher cap (doubled, up to
      // the model ceiling). A cut inside prose is kept and the model is told to
      // go on. The count caps both, so the loop cannot spin forever.
      if (toolUses.length > 0) {
        const raised = Math.min(modelMaxOutputTokens(opts.model), (opts.maxTokens ?? DEFAULT_MAX_TOKENS) * 2);
        if (raised > (opts.maxTokens ?? DEFAULT_MAX_TOKENS)) {
          maxTokensRetries++;
          // The cut calls were already announced at content_block_start and
          // will never run: close each as an error, or the turn ends with a
          // green tick on a call nobody executed.
          for (const t of toolUses) {
            handler.onToolResult(t.id!, "Tool call discarded: the output token limit cut it off; asking again.", true);
          }
          // The prose of the discarded round was already streamed: keep it in
          // the history and ask the model to go on, so it is not written twice.
          const kept = round.blocks.filter((b) => b.type === "text" && !isBlankForApi(b.text ?? ""));
          opts.history.pop();
          if (kept.length > 0) {
            opts.history.push({ role: "assistant", content: forApi(kept) });
            opts.history.push({ role: "user", content: MAX_TOKENS_RESUME_PROMPT });
            resumedText += currentText(kept);
          }
          opts = { ...opts, maxTokens: raised };
          i--; // same round, higher cap
          continue;
        }
      } else if (round.blocks.length > 0) {
        maxTokensRetries++;
        resumedText += prosaDelGiro;
        opts.history.push({ role: "user", content: MAX_TOKENS_RESUME_PROMPT });
        continue;
      }
    }
    if (round.stopReason !== "tool_use" || toolUses.length === 0) {
      finalText = resumedText + currentText(round.blocks);
      const end = roundEnd(round.stopReason, toolUses.length, round.blocks.length, round.stopDetails);
      // IN THE LOG TOO. This death used to leave exactly one line behind —
      // «Empty response» from the route — which named the symptom and not the
      // cause, and sent the search towards quota, context and the network.
      if (end.end === "refusal") {
        console.warn(`[agent-loop] rifiuto dell'API: ${end.detail ?? "senza spiegazione"}`);
      }
      if (end.end === "error") {
        // A CUT ROUND IS NOT A FINISHED TURN, so it does not leave through
        // `onDone`: the route finalizes an `onError` with a notice, and the
        // dispatcher retries. Going out of the door marked "finished" is
        // exactly what made this death silent.
        handler.onError(end.detail ?? "il giro si e' interrotto a meta'");
        return { turnEnd: end, text: finalText, usage: total };
      }
      // THE COUNT TRAVELS WITH THE END, or nobody ever sees it.
      //
      // The footer under a message opens on `usagePromptTokens > 0`, and that
      // number reaches the row from the usage a provider reports when the turn
      // ends. This loop counted every round into `total` and then called
      // `onDone` without it: the numbers existed and died here. Measured on the
      // live database - 0 assistant rows out of 755 carry usage for this
      // runtime, against 103 of 104 for the CLI one, which is why the chat
      // showed no consumption at all.
      //
      // `recordTurnUsage` does NOT cover this: it feeds an in-memory registry
      // whose only reader is its own test, and it empties on every restart.
      handler.onDone?.({ result: finalText, turnEnd: end, usage: toProviderUsage(total) });
      return { turnEnd: end, text: finalText, usage: total };
    }
    // After a resume the reply spans several rounds: the prose said before a
    // tool call belongs to the final text too.
    if (resumedText) resumedText += prosaDelGiro;

    const results: Block[] = [];
    for (const t of toolUses) {
      // Il permesso si valuta PRIMA di eseguire, e un rifiuto è un risultato di
      // tool come un altro: l'agente lo legge, capisce perché, e cambia strada.
      // Farlo fallire con un'eccezione gli farebbe sparire il turno sotto i
      // piedi per una regola che poteva semplicemente rispettare.
      // FROM HERE THE TOOL IS RUNNING, and this is the only place that knows
      // it. The announcement went out at `content_block_start`, while the
      // model was still writing the call; whoever suspends a watchdog on "a
      // tool is running" must hang it on this signal, not on that one.
      handler.onToolExecStart?.(t.id!);
      // A TOOL THAT ASKS THE HUMAN NEEDS A FORM ON SCREEN, and this is where
      // the native runtime says so.
      //
      // The panel is rendered from the detector's verdict - the answer channel
      // (`/api/sessions/:key/ask-user`) only carries the reply back, and its
      // own comment says the form is already up by the time it starts waiting.
      // The CLI provider has always called the detector here; this runtime
      // never did, so `ask_user_question` blocked the turn with the question
      // sitting in the database and no control on screen. Observed on
      // 2026-08-28: a chat parked for minutes, unanswerable by anyone.
      //
      // Fired BEFORE the call, because the handler is what blocks: it long
      // polls for the answer, so anything published afterwards would arrive
      // once the wait is already over.
      //
      // `opts.allowTool` only exists for a child (subagent policy or remote-node
      // spec), whose chat nobody watches: showing the panel here and denying the
      // call a few lines below (CHILD_FORBIDDEN_TOOL) still left the box sitting
      // in the hidden topic, because the broadcast ran first. A child's question
      // never reaches the screen at all; it comes back as a denied tool result.
      const askSchema = opts.allowTool ? null : detectUserInputRequest({ name: t.name!, input: t.input ?? {} });
      if (askSchema) handler.onUserInputRequired?.(t.id!, t.name!, askSchema);
      // `bash`'s own cwd, resolved the same way `watchTurnCreations` does,
      // so a relative `rm` (`rm -rf scratch`, run from the turn's temp folder)
      // is judged on where it actually lands, not rejected for having no
      // leading `/`.
      const bashInput = (t.input ?? {}) as Record<string, unknown>;
      const bashCwd = t.name === "bash"
        ? resolve(opts.toolContext.workspace, String(bashInput.cwd ?? opts.toolContext.workspace))
        : undefined;
      const verdict = decide(t.name!, bashInput, opts.autonomy ?? DEFAULT_AUTONOMY, { ...turnScope, cwd: bashCwd ?? opts.toolContext.workspace });
      // THE USER'S HOOK SPEAKS AFTER THE PERMISSION, never instead of it
      // (HOOKS-02): a tool the verdict denied is not offered to the hook, and
      // a tool the verdict allowed can still be refused by the user's own
      // rule. The refusal takes the same door as a denied permission, so the
      // agent reads the reason and changes course instead of losing the turn.
      const hookVeto = verdict.allow && opts.hooks && !ROUTE_HOOKED_TOOLS.has(t.name!)
        ? await opts.hooks.run("pre-tool", {
          hook_event_name: "pre-tool",
          session_id: opts.sessionId ?? "",
          cwd: opts.toolContext.workspace,
          tool_name: t.name!,
          tool_input: t.input ?? {},
        })
        : null;
      // Looked at before the call: only what is not there yet can become the turn's own.
      const ran = (hookVeto?.ok && hookVeto.updatedInput ? hookVeto.updatedInput : t.input ?? {}) as Record<string, unknown>;
      const claimCreations = verdict.allow ? watchTurnCreations(t.name!, ran, opts.toolContext.workspace) : null;
      // Tre famiglie di tool, un solo giro. I mestieri di Topics passano dai
      // loro handler (`topics-tools.ts`), quelli di macchina dai nostri, e i
      // tool dei server MCP globali dalla flotta (`mcp-fleet.ts`).
      // The MCP branch goes FIRST and it is the only one keyed on a prefix:
      // `mcp__<server>__<tool>` is a name WE built when mounting, so it cannot
      // collide with a native tool, while the other two are told apart by the
      // table that owns their names.
      // `tool_search` loads schemas and runs nothing: it searches the MCP tools
      // this round already offers, which the sub-agent policy has filtered.
      const out: ToolResult = opts.allowTool && t.name !== TOOL_SEARCH_NAME && !opts.allowTool(t.name!)
        ? { content: `tool not available to this sub-agent: ${t.name}`, isError: true }
        : !verdict.allow
        ? { content: verdict.reason, isError: true }
        : hookVeto && !hookVeto.ok
          ? { content: hookVeto.reason, isError: true }
        : t.name === TOOL_SEARCH_NAME
          ? runToolSearch((t.input ?? {}) as Record<string, unknown>, (offeredTools?.() ?? []).filter((x) => isDeferrableTool(x.name)))
        : isMcpTool(t.name!)
          ? await executeMcpTool(t.name!, (t.input ?? {}) as Record<string, unknown>, (tail) => handler.onToolUpdate?.(t.id!, tail))
          : opts.topics && isTopicsTool(t.name!)
            ? await executeTopicsTool(t.name!, (t.input ?? {}) as Record<string, unknown>, opts.topics, opts.signal)
            // The context is per CALL: the running output goes out under this
            // call's id, as `stream:tool_update`, the channel the other
            // providers already use (CHAT-NTOOL-04).
            // A `pre-tool` hook may have rewritten the input (the browser preload, HOOKS-05).
            : await executeTool(t.name!, (hookVeto?.ok && hookVeto.updatedInput ? hookVeto.updatedInput : t.input ?? {}) as Record<string, any>, {
              ...opts.toolContext,
              // This round's results are not in the history yet: both count.
              imageViews: (id) => countImageViews([...opts.history.flatMap((m) => (typeof m.content === "string" ? [] : m.content)), ...results], id),
              onOutput: (tail) => handler.onToolUpdate?.(t.id!, tail),
            });
      // A `post-tool` hook can add a note to the result the model reads (HOOKS-06).
      if (opts.hooks && verdict.allow && !(hookVeto && !hookVeto.ok) && !ROUTE_HOOKED_TOOLS.has(t.name!)) {
        const after = await opts.hooks.run("post-tool", {
          hook_event_name: "post-tool",
          session_id: opts.sessionId ?? "",
          cwd: opts.toolContext.workspace,
          tool_name: t.name!,
          tool_input: t.input ?? {},
        });
        if (after.ok && after.additionalContext) out.content = `${out.content}\n\n${after.additionalContext}`;
      }
      if (!out.isError) claimCreations?.(turnCreatedPaths);
      handler.onToolResult(t.id!, out.content, out.isError);
      // EVERY RESULT IS CAPPED HERE, whichever family produced it (machine,
      // Topics, MCP): one place, one budget. The UI above gets the whole
      // output; what enters the history is head and tail with a notice on how
      // to read the rest. Without this, two big reads in one round could push
      // a 200k window past its limit on their own, and the resulting 400 sat
      // in the session for good. The same clip, tighter, is what the
      // compaction applies to the tail when everything else has failed.
      //
      // AN IMAGE NEVER GOES THROUGH `clipToolResult`: that function slices a
      // string by character count, and slicing base64 produces bytes that no
      // longer decode to anything. Only the text half of an image result is
      // clipped; the image blocks ride along untouched.
      results.push({
        type: "tool_result",
        tool_use_id: t.id,
        content: await toolResultContent(out),
        ...(out.isError ? { is_error: true } : {}),
      });
      // IL TURNO PUÒ ESSERE MORTO MENTRE QUESTO TOOL GIRAVA.
      //
      // Il controllo in cima al `for` esterno non basta: un turno sta quasi
      // sempre fermo qui dentro, e riprendere il giro vorrebbe dire spendere
      // una chiamata al modello — e i secondi che lo spegnimento non ha — per
      // una risposta che nessuno leggerà. Peggio: senza uscire di qui non si
      // chiama `onAborted`, e senza `onAborted` la route non finalizza, quindi
      // la chat resta con la risposta troncata e nessuna spiegazione. È
      // esattamente il 20/08 su topic:9f9e9629.
      //
      // Si esce SUBITO, con la prosa già scritta e la causa che viaggia nel
      // segnale: il cartello lo compone `cancelledNotice` a valle.
      if (opts.signal?.aborted) {
        // The calls that already ran are facts a Stop does not undo (a delete
        // stays deleted), so their results join the history before leaving.
        // Left in this local array, the next turn's repair
        // (`pruneDanglingToolUses`) dropped every call of the round and the
        // model redid them from the first one: topic:a8e641bb, 2026-12-15,
        // three Google writes sent twice. Calls that never started stay
        // unanswered, and only those are pruned.
        opts.history.push({ role: "user", content: results });
        const causa = stopCauseFromSignal(opts.signal);
        const end: TurnEndInfo = causa ? { end: "cancelled", cause: causa } : { end: "cancelled" };
        handler.onAborted?.({ result: finalText, turnEnd: end, usage: toProviderUsage(total) });
        return { turnEnd: end, text: finalText, usage: total };
      }
    }
    // WHAT THE PERSON WROTE MEANWHILE GOES IN NOW, after the results the
    // model asked for (the API wants every `tool_result` first) and before
    // the reminder, so the model reads it on this very next call instead of
    // after the whole turn. A failing source never costs the round.
    // Not on the last round allowed: no call follows it, and a message taken
    // here would be marked read by a model that never saw it. Left in the
    // queue, it goes as a turn of its own.
    let steered: string[] = [];
    if (i < MAX_ITERATIONS - 1) try { steered = opts.takeSteer?.() ?? []; } catch (err) {
      console.warn(`[native] steer: could not read the waiting messages: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (steered.length > 0) {
      console.log(`[native] steer: session_key=${opts.sessionId ?? "unknown"} round=${i + 1} messages=${steered.length}`);
    }
    const nudge = opts.delegation?.observe(
      toolUses.map((t) => (t as { name: string }).name),
      round.usage.input + round.usage.cacheRead + round.usage.cacheWrite,
    );
    opts.history.push({
      role: "user",
      content: [
        ...results,
        ...steered.map((text): Block => ({ type: "text", text })),
        ...(nudge ? [{ type: "text", text: nudge } as Block] : []),
        ...(opts.reminder ? [{ type: "text", text: opts.reminder }] : []),
      ],
    });
  }

  // Tetto raggiunto. È una fine anomala e va detta — ma va detta per quello che
  // è. `fermato dopo N giri di tool` su una card diventa «Errore del provider»,
  // e manda a cercare un guasto di rete che non c'è: il turno ha finito il
  // budget di giri, il lavoro è salvo, e la ripresa continua la stessa sessione.
  const detail =
    `il turno ha esaurito i ${MAX_ITERATIONS} giri di tool a disposizione (non è un guasto: ` +
    `il lavoro resta nella sessione e il server lo riprende da solo, una volta; se anche la ripresa ` +
    `esaurisce i giri si ferma e lo scrive qui). Se questo compito ne serve di più, alza TOPICS_MAX_TOOL_ROUNDS`;
  handler.onError(detail);
  // `tool-budget`, not `provider-error`: the cause is what lets the goal loop
  // and the one-shot resume (`services/goal-continuation.ts`) tell OUR ceiling
  // from a fault. The dispatcher still reads it as a provider error for its
  // free retries (`end === "error"`), so a card loses nothing.
  return { turnEnd: { end: "error", cause: "tool-budget", detail }, text: finalText, usage: total };
}
