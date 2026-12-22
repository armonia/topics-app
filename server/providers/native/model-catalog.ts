/**
 * The native engine's model catalog follows Anthropic's own list.
 *
 * WHY. The catalog was a list typed by hand (now `TESTED_MODELS` below), and a
 * model missing from it cannot be routed to this engine. Every release needed
 * an edit: on 21/12/2026 Opus 5.6 and Sonnet 5.6 shipped and Topics kept
 * offering 5.5 until someone noticed. `GET /v1/models` answers on the OAuth
 * endpoint with the subscription token (probed 22/12/2026: 200, 16 ids with
 * their family in `line`, Opus 5.6 and Sonnet 5.6 first), so the list can be
 * read instead of written.
 *
 * WHAT IS ADDED. Only releases NEWER than the newest tested id of their family:
 * the hand list stays the floor (it carries the `[1m]` ids, which the API does
 * not list, and ids probed on this endpoint), and the picker does not fill up
 * with every old version the API still serves. A new release gets its `[1m]`
 * sibling when the newest tested id of its family has one: the long window is
 * a property of the family on this subscription (Haiku never had it).
 *
 * FAILURE. Missing token, network error, error status, unexpected payload: the
 * catalog is the hand list, as before. Never empty, never blocking a turn.
 */

import { getAccessToken } from "./auth";
import { anthropicBaseUrl } from "./base-url";
import { claudeCliUserAgent } from "./cli-user-agent";
import { splitLongWindow } from "./long-window";
import { isTestProcess } from "../../lib/data-dir";
import { CLAUDE_NEWEST, parseClaudeModelId } from "../../../shared/claude-model-id";

/**
 * Model ids the native engine accepts.
 *
 * This is the TESTED floor of the catalog, not the whole catalog: since
 * 22/12/2026 `/v1/models` answers on the OAuth endpoint (16 ids, each with its
 * family), and `nativeCatalog()` below adds every release newer than the ids
 * here. The old note said the endpoint had no catalog; it has one now.
 *
 * ── Why the 5 family arrived late, and what it cost ───────────────────────
 * This list is not cosmetic: `routes/chat.ts` uses it as a GUARD. A requested
 * model missing here is dropped with `Dropping stale model override`, and the
 * session falls back to {@link DEFAULT_MODEL}.
 *
 * While the list stopped at generation 4-6, every board card asking for
 * `claude-opus-5[1m]` (that is, all of them) silently ran on
 * `claude-sonnet-4-6`. The picker said Opus 5, the bar under the composer said
 * Opus 5, and the turn was Sonnet. On 18/08 that drop line showed up in bursts
 * in the log, while `agent-loop.ts` could already run the `[1m]` suffix (see
 * `long-window.ts`, landed 17/08): only the permission was missing.
 *
 * The ids below are PROVEN, not deduced: a 1-token request per id on the OAuth
 * endpoint with the loop's own headers, all 200 (19/08/2026). If one is added
 * later, probe it the same way before writing it.
 * The 5.5 family was probed on 2026-09-23 through runAgentTurn: 200 once the
 * user-agent follows the installed CLI (cli-user-agent.ts), 400 at 2.1.0.
 *
 * Today the guard is the Topics routing switch: `isTopicsModelServed`
 * (shared/task-coding-models.ts) disables the switch for any model missing
 * here, so a model Claude Code offers and this list lacks cannot be routed.
 * Probed on 2026-09-28 through runAgentTurn, max_tokens 1, user-agent
 * claude-cli/2.1.284, against the Claude Code catalog of that day:
 * 200 for claude-fable-5-1 (claude-fable-5-2 added 2026-11, the one Claude Code
 * 2.1.322 ships as "Fable 5.2"; same family and price as 5-1, not probed here), claude-opus-4-8, claude-opus-4-8[1m],
 * claude-sonnet-5-5, claude-sonnet-5-5[1m] (added below) and claude-haiku-4-5
 * (an alias of the dated id, see NATIVE_MODEL_ALIASES). Left out:
 * claude-sonnet-4-6[1m] answered 429 "Usage credits are required for long
 * context requests", claude-haiku-3-55 answered 404 not_found_error.
 * claude-haiku-5-5 probed on 2026-10-11 on the same OAuth endpoint, no beta:
 * 200 at max_tokens 1, and 200 on a 780k-token request (a million is its
 * standard window, see shared/context-window.ts).
 * claude-opus-5-6, claude-opus-5-6[1m], claude-sonnet-5-6 and
 * claude-sonnet-5-6[1m] probed on 2026-12-22, max_tokens 1, OAuth headers of
 * the loop (beta context-1m on the [1m] ids): 200 for all four, and the API
 * answered with the same model id.
 */
export const TESTED_MODELS: readonly string[] = [
  "claude-opus-5-6[1m]",
  "claude-opus-5-6",
  "claude-opus-5-5[1m]",
  "claude-opus-5-5",
  "claude-opus-5[1m]",
  "claude-opus-5",
  "claude-sonnet-5-6[1m]",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5[1m]",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-4-8[1m]",
  "claude-opus-4-8",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-5-5",
  "claude-haiku-4-5-20251001",
];

/** A fresh list is reused for this long; a release a day late is fine. */
const LIVE_TTL_MS = 6 * 60 * 60_000;
/** After a failure, wait this long before asking again. */
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

/** One active row of `/v1/models`, with the fields Topics reads. */
export interface LiveModel {
  id: string;
  /** ISO date of the release, null when the row has none. */
  createdAt: string | null;
  /** The input window the API declares for this id (1M for every model from 4.6 up, 22/12/2026). */
  maxInputTokens: number | null;
}

interface LiveCache {
  models: LiveModel[];
  at: number;
}

let cache: LiveCache | null = null;
let lastFailureAt = 0;
let inflight: Promise<LiveModel[] | null> | null = null;

/** Active rows from a `/v1/models` body, or null when the shape is not the expected one. */
export function modelsFromBody(body: unknown): LiveModel[] | null {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return null;
  const models: LiveModel[] = [];
  for (const row of data) {
    const r = row as { id?: unknown; lifecycle?: unknown; deprecated_at?: unknown; created_at?: unknown; max_input_tokens?: unknown };
    if (typeof r?.id !== "string" || !r.id.trim()) continue;
    if (r.lifecycle === "deprecated" || r.lifecycle === "retired" || (typeof r.deprecated_at === "string" && r.deprecated_at)) continue;
    const window = typeof r.max_input_tokens === "number" && Number.isFinite(r.max_input_tokens) && r.max_input_tokens > 0 ? r.max_input_tokens : null;
    models.push({ id: r.id.trim(), createdAt: typeof r.created_at === "string" ? r.created_at : null, maxInputTokens: window });
  }
  return models;
}

/** Active ids from a `/v1/models` body, or null when the shape is not the expected one. */
export function idsFromModelsBody(body: unknown): string[] | null {
  return modelsFromBody(body)?.map((m) => m.id) ?? null;
}

/**
 * The hand list plus every live release newer than the newest hand id of its
 * family, each with a `[1m]` sibling when that family's newest hand id has one.
 * New ids go first in their family's position order (newest first), the hand
 * list keeps its order after them.
 */
export function mergeCatalog(fixed: readonly string[], live: readonly string[]): string[] {
  // Per family: the newest tested version, and whether that version has a `[1m]` id.
  const newest = new Map<string, { rank: number; long: boolean }>();
  for (const id of fixed) {
    const parsed = parseClaudeModelId(id);
    if (!parsed) continue;
    const long = splitLongWindow(id).longWindow;
    const cur = newest.get(parsed.family);
    if (!cur || parsed.rank > cur.rank) newest.set(parsed.family, { rank: parsed.rank, long });
    else if (parsed.rank === cur.rank && long) cur.long = true;
  }
  const releases = live
    .map((id) => ({ id, parsed: parseClaudeModelId(id) }))
    .filter((x) => x.parsed && x.parsed.rank > (newest.get(x.parsed.family)?.rank ?? Infinity))
    .sort((a, b) => b.parsed!.rank - a.parsed!.rank);
  const added: string[] = [];
  for (const { id, parsed } of releases) {
    if (added.includes(id)) continue;
    if (newest.get(parsed!.family)!.long) added.push(`${id}[1m]`);
    added.push(id);
  }
  return [...added, ...fixed];
}

async function fetchLiveModels(): Promise<LiveModel[] | null> {
  const token = await getAccessToken().catch(() => null);
  if (!token) return null;
  const res = await fetch(`${anthropicBaseUrl()}/v1/models?limit=1000`, {
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      "user-agent": claudeCliUserAgent(),
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET /v1/models answered ${res.status}`);
  const models = modelsFromBody(await res.json());
  if (!models) throw new Error("GET /v1/models: unexpected body");
  return models;
}

function refresh(): Promise<LiveModel[] | null> {
  inflight ??= fetchLiveModels()
    .then((models) => {
      if (models) cache = { models, at: Date.now() };
      return models;
    })
    .catch((err: unknown) => {
      lastFailureAt = Date.now();
      console.warn(`[native] model list unavailable, using the tested list: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * The live ids, read at most every {@link LIVE_TTL_MS}. The first call waits
 * for the answer (bounded by the fetch timeout); later ones return the cached
 * list and refresh it in the background. Under `bun test` it never calls out.
 */
export async function liveModelIds(): Promise<string[]> {
  return (await liveModels()).map((m) => m.id);
}

/** The live rows, same cadence and same rules as {@link liveModelIds}. */
export async function liveModels(): Promise<LiveModel[]> {
  if (isTestProcess()) return cache?.models ?? [];
  const now = Date.now();
  const fresh = cache && now - cache.at < LIVE_TTL_MS;
  const mayAsk = now - lastFailureAt >= RETRY_AFTER_FAILURE_MS;
  if (!fresh && mayAsk) {
    if (!cache) return (await refresh()) ?? [];
    void refresh();
  }
  return cache?.models ?? [];
}

/** The rows already fetched, without waiting: for the sync readers (windows, aliases). */
export function cachedLiveModels(): readonly LiveModel[] {
  return cache?.models ?? [];
}

const cachedLiveIds = (): string[] => cachedLiveModels().map((m) => m.id);

/**
 * The window the API declares for each of `models`, keyed by the model as the
 * picker names it. A `[1m]` id is left to the table (its marker is the long
 * window); an id without a row of its own reads the row of the same family and
 * version (`claude-haiku-4-5` reads `claude-haiku-4-5-20251001`). Declared
 * beats the table in `contextWindowFor`, so the picker stops guessing: on
 * 22/12/2026 it drew 200K for a bare `claude-opus-5-6` that took a
 * 645,032-token request.
 */
export function declaredWindows(models: readonly string[], rows: readonly LiveModel[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const model of models) {
    if (splitLongWindow(model).longWindow) continue;
    const exact = rows.find((r) => r.id === model);
    const parsed = parseClaudeModelId(model);
    const row = exact ?? (parsed
      ? rows.find((r) => {
        const p = parseClaudeModelId(r.id);
        return p !== null && p.family === parsed.family && p.rank === parsed.rank;
      })
      : undefined);
    if (row?.maxInputTokens) out[model] = row.maxInputTokens;
  }
  return out;
}

/**
 * The engine's catalog: the tested list plus the live releases newer than it.
 * Sync on purpose, from the cached live list: the routing rule and the turn
 * read it without waiting on the network; `listModels` awaits a first fetch.
 */
export function nativeCatalog(live: readonly string[] = cachedLiveIds()): string[] {
  return mergeCatalog(TESTED_MODELS, live);
}

const ALIAS_RE = /^(opus|sonnet|haiku|fable)(\[1m\])?$/;

function newestServed(family: string, catalog: readonly string[], long: boolean): string | null {
  let best: { id: string; rank: number } | null = null;
  for (const id of catalog) {
    const parsed = parseClaudeModelId(id);
    if (!parsed || parsed.family !== family || splitLongWindow(id).longWindow) continue;
    if (!best || parsed.rank > best.rank) best = { id, rank: parsed.rank };
  }
  if (!best) return null;
  return long && catalog.includes(`${best.id}[1m]`) ? `${best.id}[1m]` : best.id;
}

const warnedResolutions = new Set<string>();

/**
 * The id a turn sends for `requested`.
 * - An alias (`opus`, `sonnet[1m]`) is the newest served id of its family.
 * - An id in the catalog, or one the live list says the API serves, is itself.
 * - A Claude id nobody serves is the newest id of the SAME family, with a log:
 *   never another tier. Before, nothing translated it and a 404 ended the turn;
 *   older guards dropped it to the default, which is Sonnet, so an Opus request
 *   ran on Sonnet without a word.
 * - Anything else (another vendor, a gateway id) passes untouched.
 */
export function servedModelId(
  requested: string,
  catalog: readonly string[] = nativeCatalog(),
  live: readonly string[] = cachedLiveIds(),
): string {
  const raw = requested.trim();
  const alias = ALIAS_RE.exec(raw.toLowerCase());
  if (alias) return newestServed(alias[1]!, catalog, Boolean(alias[2])) ?? raw;
  if (catalog.includes(raw) || live.includes(splitLongWindow(raw).model)) return raw;
  const parsed = parseClaudeModelId(raw);
  if (!parsed) return raw;
  const resolved = newestServed(parsed.family, catalog, splitLongWindow(raw).longWindow);
  if (!resolved) return raw;
  if (!warnedResolutions.has(raw)) {
    warnedResolutions.add(raw);
    console.warn(`[native] model ${raw} is not served: running ${resolved}, the newest of the same family`);
  }
  return resolved;
}

/**
 * The newest id of `family` this engine serves: the live list when it is
 * known, `CLAUDE_NEWEST` (in the tested list) as the floor. The aliases and the
 * built-in defaults read it, so the next release reaches them with no edit.
 */
export function newestClaudeId(family: keyof typeof CLAUDE_NEWEST, catalog: readonly string[] = nativeCatalog()): string {
  return newestServed(family, catalog, false) ?? CLAUDE_NEWEST[family];
}
