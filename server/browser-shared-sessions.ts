/**
 * Browser sessions shared PER SITE across every topic and agent (card 3f468723, point 3).
 *
 * Each topic keeps its own storage state (`browser-state/<topicId>/storage.json`).
 * On top of that, a site whose login has been proven valid is published to
 * `browser-state/_shared/<site>.json`, and every context created afterwards
 * starts from those cookies and localStorage origins: log in once, every topic
 * is logged in.
 *
 * The security rule: a site is published ONLY when the connections registry
 * holds a "browser-session" row for it whose last check passed (valid or
 * expiring), i.e. the page visible only to logged-in users opened. A random
 * site an agent visited never leaks into other topics. Loopback, private and
 * IP hosts are never shared: they are dev servers and previews, not identities.
 *
 * Everything here is best-effort and pure where it can be: the file location
 * and the registry rows are injectable so tests touch no network and no
 * production state.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { writeFileAtomic } from "../scripts/lib/state/atomic-write";
import { browserStateBaseDir, type BrowserStorageState } from "./browser-state-store";
import { loadConnections } from "./services/connections-registry";
import type { ConnectionRow } from "../shared/connections";

type Cookie = BrowserStorageState["cookies"][number];
type Origin = BrowserStorageState["origins"][number];

/** One site's slice of a storage state, as stored in `_shared/<site>.json`. */
export interface SharedSiteState {
  site: string;
  updatedAt: string;
  cookies: Cookie[];
  origins: Origin[];
}

export function sharedSessionsDir(): string {
  return join(browserStateBaseDir(), "_shared");
}

/**
 * The site a host belongs to: its last two labels ("a.b.example.com" ->
 * "example.com"). Deliberately simple (no public suffix list): a two-level
 * suffix like "co.uk" would only be shared if someone registered it as a
 * connection, which nobody does. Returns null for hosts that must never be
 * shared: IPs, localhost, .local/.localhost, bare hostnames.
 */
export function siteOf(host: string | null | undefined): string | null {
  if (!host) return null;
  let h = host.trim().toLowerCase();
  // Accept a full URL too (the registry row may carry one).
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(h)) {
    try { h = new URL(h).hostname; } catch { return null; }
  }
  h = h.replace(/^\.+/, "").replace(/\.+$/, "");
  if (!h) return null;
  if (h.includes(":") || h.startsWith("[")) return null; // IPv6
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return null; // IPv4
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return null;
  const labels = h.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  if (!labels.every((l) => /^[a-z0-9-]+$/.test(l))) return null;
  return labels.slice(-2).join(".");
}

function originSite(origin: string): string | null {
  try { return siteOf(new URL(origin).hostname); } catch { return null; }
}

/** The cookies and localStorage origins of `site` inside a storage state. */
export function extractSiteState(state: BrowserStorageState, site: string): SharedSiteState {
  return {
    site,
    updatedAt: new Date().toISOString(),
    cookies: (state.cookies ?? []).filter((c) => siteOf(c.domain) === site),
    origins: (state.origins ?? []).filter((o) => originSite(o.origin) === site),
  };
}

function cookieKey(c: Cookie): string {
  return `${c.name}\u0000${c.domain.replace(/^\./, "").toLowerCase()}\u0000${c.path}`;
}

/** Session cookies (expires -1) count as the nearest expiry. */
function expiryOf(c: Cookie): number {
  return typeof c.expires === "number" && c.expires > 0 ? c.expires : 0;
}

/**
 * Lays shared site states over a topic's own state. Same cookie (name, domain,
 * path): the one expiring later wins, and a tie keeps the topic's, so a cookie
 * the topic refreshed more recently is never overwritten by an older shared
 * copy. An origin the topic lacks is added; one it has keeps its own values
 * and only gains the keys it is missing.
 */
export function mergeSharedIntoState(
  state: BrowserStorageState | null | undefined,
  shared: Array<Pick<SharedSiteState, "cookies" | "origins">>,
): BrowserStorageState {
  const base: BrowserStorageState = {
    ...(state ?? {}),
    cookies: [...(state?.cookies ?? [])],
    origins: (state?.origins ?? []).map((o) => ({ ...o, localStorage: [...(o.localStorage ?? [])] })),
  } as BrowserStorageState;
  const byKey = new Map<string, number>();
  base.cookies.forEach((c, i) => byKey.set(cookieKey(c), i));
  const byOrigin = new Map<string, Origin>();
  for (const o of base.origins) byOrigin.set(o.origin, o);

  for (const s of shared) {
    for (const c of s.cookies ?? []) {
      const k = cookieKey(c);
      const i = byKey.get(k);
      if (i === undefined) {
        byKey.set(k, base.cookies.length);
        base.cookies.push(c);
      } else if (expiryOf(c) > expiryOf(base.cookies[i])) {
        base.cookies[i] = c;
      }
    }
    for (const o of s.origins ?? []) {
      const mine = byOrigin.get(o.origin);
      if (!mine) {
        const copy = { ...o, localStorage: [...(o.localStorage ?? [])] };
        byOrigin.set(o.origin, copy);
        base.origins.push(copy);
        continue;
      }
      const have = new Set(mine.localStorage.map((e) => e.name));
      for (const e of o.localStorage ?? []) if (!have.has(e.name)) mine.localStorage.push(e);
    }
  }
  return base;
}

function siteFile(site: string, dir: string): string {
  return join(dir, `${site.replace(/[^a-z0-9.-]/g, "_")}.json`);
}

function readSiteFile(file: string): SharedSiteState | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as SharedSiteState;
    if (!parsed || typeof parsed.site !== "string" || !Array.isArray(parsed.cookies)) return null;
    return { ...parsed, origins: Array.isArray(parsed.origins) ? parsed.origins : [] };
  } catch {
    return null;
  }
}

/** Every published site state (empty when none or unreadable). */
export function loadSharedSessions(dir = sharedSessionsDir()): SharedSiteState[] {
  if (!existsSync(dir)) return [];
  const out: SharedSiteState[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const s = readSiteFile(join(dir, name));
    if (s) out.push(s);
  }
  return out;
}

/**
 * The sites allowed to be shared: registry rows of kind "browser-session" with
 * a `site` and a last check that passed. Rows are injectable for tests.
 */
export function allowedSharedSites(rows: ConnectionRow[] = loadConnections()): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "browser-session") continue;
    if (r.status !== "valid" && r.status !== "expiring") continue;
    const site = siteOf(r.site);
    if (site) out.add(site);
  }
  return out;
}

/**
 * Publishes the allowed sites found in `state` to the shared store. The fresh
 * slice is merged with what is already published by the same later-expiry
 * rule (fresh wins ties), so a topic holding an older copy cannot roll back a
 * newer login made in another topic. Returns the sites written.
 */
export function publishSharedSessions(
  state: BrowserStorageState,
  allowedSites: Iterable<string>,
  dir = sharedSessionsDir(),
): string[] {
  const written: string[] = [];
  for (const raw of allowedSites) {
    const site = siteOf(raw);
    if (!site) continue;
    const slice = extractSiteState(state, site);
    if (slice.cookies.length === 0 && slice.origins.length === 0) continue;
    const file = siteFile(site, dir);
    const prev = existsSync(file) ? readSiteFile(file) : null;
    const merged = prev ? mergeSharedIntoState({ cookies: slice.cookies, origins: slice.origins }, [prev]) : slice;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out: SharedSiteState = { site, updatedAt: slice.updatedAt, cookies: merged.cookies, origins: merged.origins };
    writeFileAtomic(file, JSON.stringify(out, null, 2), { mode: 0o600 });
    written.push(site);
  }
  return written;
}

/** Hook for the browser service: merge on context creation, never throws. */
export function withSharedSessions(state: BrowserStorageState | null): BrowserStorageState | null {
  try {
    // Only sites whose connection still checks valid: a lapsed one stops being handed out.
    const allowed = allowedSharedSites();
    const shared = loadSharedSessions().filter((s) => allowed.has(s.site));
    if (shared.length === 0) return state;
    return mergeSharedIntoState(state, shared);
  } catch (err) {
    console.warn("[browser-shared-sessions] merge failed:", err);
    return state;
  }
}

/** Hook for the browser service: publish after a save, never throws. */
export function publishSharedSessionsSafe(state: BrowserStorageState): void {
  try {
    const allowed = allowedSharedSites();
    if (allowed.size === 0) return;
    publishSharedSessions(state, allowed);
  } catch (err) {
    console.warn("[browser-shared-sessions] publish failed:", err);
  }
}
