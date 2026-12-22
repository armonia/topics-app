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
 * FAILURE. No token, a network error, a non-200, a shape we do not know: the
 * catalog is the hand list, as before. Never empty, never blocking a turn.
 */

import { getAccessToken } from "./auth";
import { anthropicBaseUrl } from "./base-url";
import { claudeCliUserAgent } from "./cli-user-agent";
import { splitLongWindow } from "./long-window";
import { isTestProcess } from "../../lib/data-dir";
import { parseClaudeModelId } from "../../../shared/claude-model-id";

/**
 * I modelli che questo runtime sa usare.
 *
 * This is the TESTED floor of the catalog, not the whole catalog: since
 * 22/12/2026 `/v1/models` answers on the OAuth endpoint (16 ids, each with its
 * family), and `nativeCatalog()` below adds every release newer than the ids
 * here. The old note said the endpoint had no catalog; it has one now.
 *
 * ── Perché la famiglia 5 è arrivata in ritardo, e cosa è costata ──────────
 * Questa lista non è cosmetica: `routes/chat.ts` la usa come GUARDIA. Un
 * modello richiesto che non compare qui viene scartato con
 * `Dropping stale model override`, e la sessione cade su {@link DEFAULT_MODEL}.
 *
 * Finché la lista si è fermata alla generazione 4-6, ogni card della board che
 * chiedeva `claude-opus-5[1m]` — cioè tutte — è girata in silenzio su
 * `claude-sonnet-4-6`. Il picker diceva Opus 5, la barra sotto al composer
 * diceva Opus 5, e il turno era Sonnet. Il 18/08 quella riga di scarto compare
 * a raffica nel log, e `agent-loop.ts` sapeva già eseguire il suffisso `[1m]`
 * (vedi `long-window.ts`, atterrato il 17/08): mancava solo il permesso.
 *
 * Gli id qui sotto sono PROVATI, non dedotti: una richiesta da 1 token per id
 * sull'endpoint OAuth con gli stessi header del loop, tutti 200 (19/08/2026).
 * Se un domani se ne aggiunge uno, si prova allo stesso modo prima di scriverlo.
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

interface LiveCache {
  ids: string[];
  at: number;
}

let cache: LiveCache | null = null;
let lastFailureAt = 0;
let inflight: Promise<string[] | null> | null = null;

/** Active ids from a `/v1/models` body, or null when the shape is not the expected one. */
export function idsFromModelsBody(body: unknown): string[] | null {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const row of data) {
    const r = row as { id?: unknown; lifecycle?: unknown; deprecated_at?: unknown };
    if (typeof r?.id !== "string" || !r.id.trim()) continue;
    if (r.lifecycle === "deprecated" || r.lifecycle === "retired" || (typeof r.deprecated_at === "string" && r.deprecated_at)) continue;
    ids.push(r.id.trim());
  }
  return ids;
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

async function fetchLiveIds(): Promise<string[] | null> {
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
  const ids = idsFromModelsBody(await res.json());
  if (!ids) throw new Error("GET /v1/models: unexpected body");
  return ids;
}

function refresh(): Promise<string[] | null> {
  inflight ??= fetchLiveIds()
    .then((ids) => {
      if (ids) cache = { ids, at: Date.now() };
      return ids;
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
  if (isTestProcess()) return cache?.ids ?? [];
  const now = Date.now();
  const fresh = cache && now - cache.at < LIVE_TTL_MS;
  const mayAsk = now - lastFailureAt >= RETRY_AFTER_FAILURE_MS;
  if (!fresh && mayAsk) {
    if (!cache) return (await refresh()) ?? [];
    void refresh();
  }
  return cache?.ids ?? [];
}

/** Tests: set the live list as if `/v1/models` had answered it. */
export function setLiveModelIdsForTests(ids: string[] | null): void {
  cache = ids ? { ids, at: Date.now() } : null;
  lastFailureAt = 0;
}

/**
 * The engine's catalog: the tested list plus the live releases newer than it.
 * Sync on purpose, from the cached live list: the routing rule and the turn
 * read it without waiting on the network; `listModels` awaits a first fetch.
 */
export function nativeCatalog(live: readonly string[] = cache?.ids ?? []): string[] {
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
  live: readonly string[] = cache?.ids ?? [],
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
