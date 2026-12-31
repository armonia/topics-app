/**
 * `/api/hub/*` and `/api/switchboard/*`: the bridge to the usage hub (:3360)
 * and to switchboard (:3335), the two always-on local services whose UI moves
 * into Topics (plan: <harness-home>/docs/hub-in-topics.md, track 0).
 *
 *   /api/hub/<rest>?q          -> <hub>/api/<rest>?q
 *   /api/switchboard/<rest>?q  -> <switchboard>/api/<rest>?q
 *
 * Why a proxy and not a copy of the APIs: the hub stays up on its own
 * (delegate, the tray and the gates call it while Topics restarts), so the
 * truth lives there and Topics shows it. A copy would be a second place that
 * can be wrong.
 *
 * What the proxy does NOT let through:
 * - a path with `..`, `//` or characters outside the list: the destination is
 *   always the configured host, never a host spelled inside the path;
 * - the client's Origin, Cookie, Authorization: Topics already checked the
 *   device, and the hub refuses writes carrying a foreign Origin (right for a
 *   browser, wrong for us, a local client);
 * - a failure dressed as data: hub down is a 502 with the reason, never an
 *   empty 200 that a panel would read as "nothing to show".
 *
 * Guests never get here: `/api/hub` is not in `isGuestAllowedPath`'s allowlist.
 */
import { senderAllowed } from "../../scripts/lib/person-identities";
import { isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import type { AppContext, RouteHandler } from "../types";
import { validateWaitingOpen, type WaitingStore } from "../attention/waiting-items";
import { aggregateProxyUsage, localMidnight, proxyUsageCsv } from "../usage/proxy-usage";
import { readQuotaReadings } from "../usage/quota-readings";
import { createAccountResetsRoute } from "./account-resets";
import { parseUsageDays, parseUsageFilter, type HubUsageDays } from "../../shared/hub-usage";

export const HUB_DEFAULT_URL = "http://127.0.0.1:3360";
export const SWITCHBOARD_DEFAULT_URL = "http://127.0.0.1:3335";

/** Time allowed for the response headers. The body may last (switchboard's
 *  log SSE), so the timer stops as soon as the response starts. */
const HEADERS_TIMEOUT_MS = 10_000;
/** How long a write waits for the live reader to read the hub back. */
const WRITE_READ_BACK_MS = 3_000;

/** The proxy's rows of a window are read at most once a minute: the read is about 15 MB. Summing them again per filter is cheap. */
const USAGE_CACHE_MS = 60_000;
/** The whole body of the proxy's history, not only its headers. */
const USAGE_TIMEOUT_MS = 20_000;

const SAFE_REST = /^[A-Za-z0-9._~\-/]*$/;

export interface HubBridgeDeps {
  fetchImpl?: typeof fetch;
  /** Read on every request; null means the service is not available here. */
  hubBase?: () => string | null;
  switchboardBase?: () => string | null;
  headersTimeoutMs?: number;
  /** The live reader (server/lib/hub-live.ts) behind `GET /api/hub-live`.
   *  `refresh` runs after a write that the hub accepted, so the change (a
   *  "waiting for you" item closed) reaches every window without waiting
   *  for the next tick. */
  live?: { snapshot(): Promise<unknown>; refresh?(): Promise<void> };
  /** The inbox of items waiting for the person, owned by Topics: the hub's attention write path lands here instead of on the hub (card 10508340). */
  waiting?: WaitingStore;
}

/**
 * Where a service lives. Under e2e (TOPICS_E2E=1) there is no default: a test
 * server talking to the real hub would write real "waiting for you" items.
 */
export function upstreamBase(envName: string, fallback: string, env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env[envName]?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  return env.TOPICS_E2E === "1" ? null : fallback;
}

/** A valid `<rest>` or null. Empty is valid (`/api/hub/` -> `/api/`). */
export function safeRest(rest: string): string | null {
  if (!SAFE_REST.test(rest)) return null;
  if (rest.startsWith("/") || rest.includes("//")) return null;
  if (rest.split("/").some((seg) => seg === ".." || seg === ".")) return null;
  return rest;
}

const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "last-event-id"];
// Not content-length / content-encoding: fetch hands back a DECODED body, so
// both would describe bytes that are no longer the ones being sent.
const FORWARDED_RESPONSE_HEADERS = ["content-type"];

/**
 * The bridged write that holds the weekly caps (`budgetPct`, and `priority`,
 * which picks the default cap). Matched on either upstream and with a trailing
 * slash, so no spelling of the path goes round the check.
 */
const isCapWrite = (rest: string, method: string): boolean =>
  method !== "GET" && method !== "HEAD" && rest.replace(/\/+$/, "").toLowerCase() === "project-settings";

const isResetWrite = (rest: string, method: string): boolean =>
  method !== "GET" && method !== "HEAD" && rest.toLowerCase().startsWith("reset-credits");

export function createHubRouter(ctx: Pick<AppContext, "json" | "db" | "requestIdentity">, deps: HubBridgeDeps = {}): RouteHandler {
  const { json } = ctx;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const hubBase = deps.hubBase ?? (() => upstreamBase("TOPICS_HUB_URL", HUB_DEFAULT_URL));
  const swBase = deps.switchboardBase ?? (() => upstreamBase("TOPICS_SWITCHBOARD_URL", SWITCHBOARD_DEFAULT_URL));
  const headersTimeoutMs = deps.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
  const rowsCache = new Map<HubUsageDays, { at: number; rows: unknown[] }>();
  const accountResets = createAccountResetsRoute(ctx, { fetchImpl, hubBase });

  /**
   * `GET /api/hub-usage?days=&model=&account=&repo=`: the proxy's rows of the
   * window, summed here with the filter (shared/hub-usage.ts);
   * `GET /api/hub-usage.csv` the same rows one line each, as the hub exported them.
   */
  const hubUsage = async (url: URL, csv: boolean) => {
    const base = swBase();
    if (!base) return json({ error: "switchboard not available on this server", upstream: "switchboard" }, 503);
    const days = parseUsageDays(url.searchParams.get("days"));
    const filter = parseUsageFilter(url.searchParams);
    const now = Date.now();
    const answer = (rows: unknown[]) => (csv
      ? new Response(proxyUsageCsv(rows, days, now, filter), { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } })
      : json(aggregateProxyUsage(rows, days, now, filter)));
    const hit = rowsCache.get(days);
    if (hit && now - hit.at < USAGE_CACHE_MS) return answer(hit.rows);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), USAGE_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(`${base}/api/token-usage?since=${localMidnight(now, days - 1)}`, { signal: ac.signal, redirect: "manual" });
      if (!resp.ok) return json({ error: `switchboard answered ${resp.status}`, upstream: "switchboard" }, 502);
      const rows: unknown = await resp.json();
      if (!Array.isArray(rows)) return json({ error: "switchboard answered no list", upstream: "switchboard" }, 502);
      rowsCache.set(days, { at: now, rows });
      return answer(rows);
    } catch (err) {
      const why = ac.signal.aborted ? `timed out after ${USAGE_TIMEOUT_MS} ms` : (err instanceof Error ? err.message : String(err));
      return json({ error: `switchboard not reachable at ${base}: ${why}`, upstream: "switchboard" }, 502);
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * An open or a close of a waiting item, taken by Topics' own inbox. A close
   * is also forwarded to the hub for the ids it bridged, or its next list
   * would bring the item back. null = not ours (a close of an id the inbox
   * does not know): the hub's own handling stays.
   */
  async function waitingWrite(req: Request): Promise<Response | null> {
    const store = deps.waiting!;
    const text = await req.clone().text();
    let b: Record<string, unknown>;
    try { b = JSON.parse(text) as Record<string, unknown>; } catch { return json({ error: "invalid JSON" }, 400); }
    const readBack = async () => {
      let cap: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([deps.live?.refresh?.().catch(() => {}), new Promise<void>((r) => { cap = setTimeout(r, WRITE_READ_BACK_MS); })]);
      clearTimeout(cap);
    };
    if (b.kind === "chiudi") { // allow-italian: the hub's wire verb
      const ref = typeof b.ref === "string" ? b.ref : "";
      if (!ref) return json({ error: "ref required" }, 400);
      const hubIds = store.hubIdsOf(ref);
      if (!store.close(ref, { until: b.until })) return null;
      const base = hubBase();
      if (base) {
        await Promise.all(hubIds.map((id) => fetchImpl(`${base}/api/attesa`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "chiudi", ref: id, ...(b.until != null ? { until: b.until } : {}) }), // allow-italian: the hub's wire verb
          signal: AbortSignal.timeout(headersTimeoutMs),
        }).catch(() => {})));
      }
      await readBack();
      return json({ ok: true });
    }
    const invalid = validateWaitingOpen(b);
    if (invalid) return json({ error: invalid }, 400);
    const item = store.open(b);
    await readBack();
    return json({ ok: true, ...item });
  }

  return async (req, url, pathname, method) => {
    // The first paint of a panel: what the WebSocket would have pushed so far.
    if (pathname === "/api/hub-live" && method === "GET") {
      if (!deps.live) return json({ error: "hub live data not available on this server" }, 503);
      return json(await deps.live.snapshot());
    }
    const resets = await accountResets(req, pathname, method);
    if (resets) return resets;
    if (pathname === "/api/quota-readings" && method === "GET") {
      const readings = readQuotaReadings();
      return readings ? json({ readings }) : json({ error: "no quota history on this machine" }, 404);
    }
    if (pathname === "/api/hub-usage" && method === "GET") return hubUsage(url, false);
    if (pathname === "/api/hub-usage.csv" && method === "GET") return hubUsage(url, true);
    if (deps.waiting && method === "POST" && pathname === "/api/hub/attesa") { // allow-italian: the hub's own path
      const answered = await waitingWrite(req);
      if (answered) return answered;
    }
    let upstream: "hub" | "switchboard";
    let rest: string;
    if (pathname.startsWith("/api/hub/")) { upstream = "hub"; rest = pathname.slice("/api/hub/".length); }
    else if (pathname.startsWith("/api/switchboard/")) { upstream = "switchboard"; rest = pathname.slice("/api/switchboard/".length); }
    else return null;

    const clean = safeRest(rest);
    if (clean === null) return json({ error: "invalid path", upstream }, 400);
    // Spending a reset goes through `/api/account-resets/use` and its checks only.
    if (isResetWrite(clean, method)) return json({ error: "use /api/account-resets/use", upstream }, 403);
    if (isCapWrite(clean, method)) {
      if (!senderAllowed(ctx.requestIdentity?.(req) ?? null)) return json({ error: "owner only" }, 403);
      if (!(await isPersonForOwnSetting(req, ctx.db))) return json(personOnlyBody("changing a project's weekly budget"), 403);
    }
    const base = upstream === "hub" ? hubBase() : swBase();
    if (!base) return json({ error: `${upstream} not available on this server`, upstream }, 503);

    const headers = new Headers();
    for (const h of FORWARDED_REQUEST_HEADERS) {
      const v = req.headers.get(h);
      if (v) headers.set(h, v);
    }
    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? await req.arrayBuffer() : undefined;

    // One controller, aborted by the headers timeout or by the client leaving:
    // an SSE left open keeps the upstream request alive until someone closes it.
    const ac = new AbortController();
    const onClientGone = () => ac.abort();
    req.signal?.addEventListener("abort", onClientGone, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, headersTimeoutMs);
    let resp: Response;
    try {
      resp = await fetchImpl(`${base}/api/${clean}${url.search}`, {
        method, headers, body, signal: ac.signal, redirect: "manual",
      });
    } catch (err) {
      req.signal?.removeEventListener("abort", onClientGone);
      const why = timedOut ? `timed out after ${headersTimeoutMs} ms` : (err instanceof Error ? err.message : String(err));
      return json({ error: `${upstream} not reachable at ${base}: ${why}`, upstream }, timedOut ? 504 : 502);
    } finally {
      clearTimeout(timer);
    }

    // A redirect from the hub points at ITS host: following it in the browser
    // would leave Topics. Say what happened, without the Location.
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel();
      return json({ error: `${upstream} answered a redirect (${resp.status})`, upstream }, 502);
    }
    // A write the hub accepted is read back BEFORE the answer leaves: the
    // client re-reads `/api/hub-live` right after, and must not get the list
    // from before its own close. Bounded, so a slow hub cannot hold the write.
    if (upstream === "hub" && hasBody && resp.ok && deps.live?.refresh) {
      let cap: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        deps.live.refresh().catch(() => {}),
        new Promise<void>((r) => { cap = setTimeout(r, WRITE_READ_BACK_MS); }),
      ]);
      clearTimeout(cap);
    }
    const out = new Headers({ "cache-control": "no-store" });
    for (const h of FORWARDED_RESPONSE_HEADERS) {
      const v = resp.headers.get(h);
      if (v) out.set(h, v);
    }
    return new Response(resp.body, { status: resp.status, headers: out });
  };
}
