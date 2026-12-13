/**
 * ACCOUNTS AND QUOTAS (hub-smistamento, HUBBR-10 and HUBBR-11): what the usage
 * hub and the Claude proxy say about the plans, read into the shapes the view
 * draws, and every write the view can send.
 *
 *   /api/switchboard/profiles  the Claude accounts of the proxy (windows, cap,
 *                              priority, on/off, token) and the reserve API keys
 *   /api/switchboard/settings  the proxy's rules: on/off, automatic switch,
 *                              rotation, global caps, queue, dollar to euro
 *   hub:live pace              every plan's week and five hours, Codex and Muse
 *                              included (the proxy sees only Claude)
 *   hub:live gates             the brake: per class of work the providers in
 *                              order and today's pick, per provider braked or
 *                              free, the unlocks and the background stop
 *
 * Commands exist only where the proxy has them, i.e. on the Claude accounts:
 * Codex and Muse are read-only, with the hub's «unlock the brake for N hours».
 * Pure on purpose: the wire shapes are the part that can be wrong in silence.
 */

/** One window of a plan: the share used and when it starts again. */
export interface QuotaWindow {
  pct: number;
  resetsAtMs: number | null;
}

export type QuotaAccountState = 'in-use' | 'ready' | 'off' | 'capped' | 'limited' | 'expired';

export interface ClaudeAccount {
  name: string;
  label: string;
  /** «Max 20x», «Pro»; null when the proxy does not say. */
  plan: string | null;
  active: boolean;
  disabled: boolean;
  priority: number;
  state: QuotaAccountState;
  fiveH: QuotaWindow | null;
  week: QuotaWindow | null;
  /** The account's own caps (null = inherits), the ones in force, and whether one is reached. */
  cap: { ownFiveH: number | null; ownWeek: number | null; fiveH: number | null; week: number | null; over: boolean };
  /**
   * Why the proxy does not pick it, in the proxy's words: a window full
   * (`quota-5h`, `quota-7d`), a single model (`model`), the extra usage
   * spent, the organization refusing OAuth (`permission`, a 403), the login.
   */
  block: AccountBlock | null;
  /** Over 90% of the blocking window but not full: picked only when the others are stopped. */
  lastResort: boolean;
  /** When the proxy expects it back, ms epoch. */
  retryAfterMs: number | null;
  /** Models paused on this account while the others go on («Opus until …»). */
  modelBlocks: Array<{ label: string; untilMs: number | null }>;
  /** The proxy's guess of the minutes to the five-hour limit at today's pace, on the account in use. */
  minutesToLimit: number | null;
  /** No windows because none started: the proxy keeps it at rest on purpose. */
  dormant: boolean;
}

export type AccountBlock = 'quota-5h' | 'quota-7d' | 'model' | 'auth' | 'extra-usage' | 'permission' | 'other';

export interface ApiKey {
  name: string;
  label: string;
  priority: number;
  disabled: boolean;
}

export interface ProxyAccounts {
  accounts: ClaudeAccount[];
  keys: ApiKey[];
  allExhausted: boolean;
  /** When the first account frees up, in the proxy's words, while all are exhausted. */
  earliestReset: string | null;
}

/** The provider ids of the hub that are metered but not commanded from here. */
export const METERED_PROVIDERS = ['codex', 'muse'] as const;
export type MeteredProviderId = (typeof METERED_PROVIDERS)[number];

export interface MeteredProvider {
  provider: MeteredProviderId;
  account: string;
  fiveH: number | null;
  week: number | null;
  weekResetsAtMs: number | null;
  /** Used share against the share of the week gone: 1 is on pace. */
  pace: number | null;
  /** The hub's quota reading is old (Muse is read from a page). */
  stale: boolean;
  braked: boolean;
  brakeReason: string | null;
  /** When the hub expects to lift the brake, ms epoch; null when it does not say. */
  brakedUntil: number | null;
  /** An unlock in force until then, ms epoch. */
  unlockedUntil: number | null;
  /** The share of the week gone, where the hub says: the tick on the bar. */
  elapsedPct: number | null;
  /** The login is not usable (expired or switched off): the hub cannot read it. */
  loginDead: boolean;
  /** The account in use of its provider. */
  active: boolean;
}

export interface ProxySettings {
  proxyEnabled: boolean;
  autoSwitch: boolean;
  notifications: boolean;
  rotationStrategy: string;
  rotationIntervalMin: number;
  maxConcurrentPerAccount: number;
  serializeRequests: boolean;
  usageCap5h: number | null;
  usageCap7d: number | null;
  usageCapHoldMin: number;
  usdEur: number;
  /** Pause between two queued requests, ms (only with the queue on). */
  serializeDelayMs: number;
  /** Beta: the token use written into commits. */
  commitTokenUsage: boolean;
  /** Beta: a Haiku summary of each active session (what «Agenti e lavori» reads). */
  sessionMonitor: boolean;
}

/** The pauses the proxy takes between queued requests. */
export const SERIALIZE_DELAYS = [0, 100, 200, 500, 1000] as const;

/** The hub's classes of work, in the order a person reads them. */
export const WORK_CLASSES = ['interattivo', 'gusto', 'massivo', 'batch'] as const; // allow-italian: the hub's class ids, compared by value

export interface BrakeClass {
  id: string;
  order: string[];
  go: boolean;
  provider: string | null;
  reason: string;
}

export interface PaceLine {
  provider: string;
  account: string;
  used: number;
  elapsedPct: number | null;
  pace: number | null;
}

/** The proxy's rotation strategies, in its own order. An unknown one is shown by its id. */
export const ROTATION_STRATEGIES = ['margin', 'reset-first', 'priority', 'sticky', 'conserve', 'round-robin', 'spread', 'drain-first', 'balance'] as const;
export const ROTATION_INTERVALS = [15, 30, 60, 120] as const;
export const PARALLEL_STEPS = [2, 4, 6, 8, 12, 16] as const;
export const HOLD_STEPS = [0, 1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440] as const;
/** Hours offered by the hub's unlock and background stop. */
export const UNLOCK_HOURS = 2;
export const HOLD_HOURS = [1, 2, 4] as const;

type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** «Max 20x», «Pro», «Team»: the plan a person names; null when the proxy does not say. */
export function planName(sub: unknown, tier: unknown): string | null {
  const s = String(sub ?? '').toLowerCase();
  const t = String(tier ?? '').toLowerCase();
  if (s === 'max' || t.includes('max')) {
    const m = /(\d+)x/.exec(t);
    return m ? `Max ${m[1]}x` : 'Max';
  }
  if (s === 'pro') return 'Pro';
  if (s === 'team') return 'Team';
  if (s === 'enterprise') return 'Enterprise';
  return null;
}

/**
 * A proxy window ({utilization 0..1, reset unix s}) as a share in % and a reset
 * in ms. The proxy keeps the last reading of an account it has not used since,
 * so a window whose reset is already past describes a week (or five hours)
 * that is over: it is dropped, and the bar says it does not know, rather than
 * showing an old 100% as if it were today's.
 */
function proxyWindow(w: unknown, now: number): QuotaWindow | null {
  if (!isObject(w)) return null;
  const u = num(w.utilization);
  if (u === null) return null;
  const reset = num(w.reset);
  if (reset !== null && reset * 1000 <= now) return null;
  return { pct: Math.round(u * 100), resetsAtMs: reset === null ? null : reset * 1000 };
}

const BLOCKS: readonly string[] = ['quota-5h', 'quota-7d', 'model', 'auth', 'extra-usage', 'permission'];

/** The share of a week gone, from when it starts again: the «where you should be» tick. */
export function weekElapsedPct(resetsAtMs: number | null, now = Date.now()): number | null {
  if (resetsAtMs === null) return null;
  const left = resetsAtMs - now;
  if (left <= 0 || left > WEEK_MS) return null;
  return Math.round((1 - left / WEEK_MS) * 100);
}

const WEEK_MS = 7 * 24 * 3_600_000;

function stateOf(p: JsonObject, over: boolean, now: number): QuotaAccountState {
  if (p.disabled === true) return 'off';
  const expiresAt = num(p.expiresAt);
  const expired = p.expired === true || isObject(p.refreshFailed) || (expiresAt !== null && expiresAt < now);
  if (p.isActive !== true && expired) return 'expired';
  if (p.isActive === true) return 'in-use';
  if (over) return 'capped';
  if (p.limited === true) return 'limited';
  return 'ready';
}

/**
 * The proxy's accounts in the order they are used: the one in use, then by
 * priority (higher first), the switched-off ones last. Null when the answer is
 * not the proxy's list (proxy down, an error object).
 */
export function readProxyAccounts(raw: unknown, now = Date.now()): ProxyAccounts | null {
  if (!isObject(raw) || !Array.isArray(raw.profiles)) return null;
  const accounts: ClaudeAccount[] = [];
  for (const p of raw.profiles) {
    if (!isObject(p) || !str(p.name)) continue;
    const rl = isObject(p.rateLimits) ? p.rateLimits : {};
    const cap = isObject(p.cap) ? p.cap : {};
    const own = isObject(cap.override) ? cap.override : {};
    const inForce = isObject(cap.effective) ? cap.effective : {};
    const over = cap.over === true;
    accounts.push({
      name: String(p.name),
      label: str(p.label) ?? String(p.name),
      plan: planName(p.subscriptionType, p.rateLimitTier),
      active: p.isActive === true,
      disabled: p.disabled === true,
      priority: num(p.priority) ?? 0,
      state: stateOf(p, over, now),
      fiveH: proxyWindow(rl.fiveH, now),
      week: proxyWindow(rl.sevenD, now),
      cap: { ownFiveH: num(own.fiveH), ownWeek: num(own.sevenD), fiveH: num(inForce.fiveH), week: num(inForce.sevenD), over },
      ...blockOf(p, rl, now),
      modelBlocks: (Array.isArray(p.modelBlocks) ? p.modelBlocks : []).filter(isObject)
        .map((b) => ({ label: str(b.label) ?? str(b.model) ?? '', untilMs: num(b.until) }))
        .filter((b) => b.label !== '' && (b.untilMs === null || b.untilMs > now)),
      minutesToLimit: p.isActive === true ? num(p.minutesToLimit) : null,
      dormant: p.dormant === true,
    });
  }
  const rank = (a: ClaudeAccount) => (a.active ? 0 : a.disabled ? 2 : 1);
  accounts.sort((a, b) => rank(a) - rank(b) || b.priority - a.priority);
  const keys: ApiKey[] = (Array.isArray(raw.apiProfiles) ? raw.apiProfiles : [])
    .filter((k): k is JsonObject => isObject(k) && !!str(k.name))
    .map((k) => ({ name: String(k.name), label: str(k.label) ?? String(k.name), priority: num(k.priority) ?? 0, disabled: k.disabled === true }))
    .sort((a, b) => b.priority - a.priority);
  return { accounts, keys, allExhausted: raw.allExhausted === true, earliestReset: str(raw.earliestReset) };
}

/**
 * The proxy's reason for not picking an account, as its dashboard reads it:
 * from 90% a window is no longer chosen but still served, so «last resort»
 * until it is really full.
 */
function blockOf(p: JsonObject, rl: JsonObject, now: number): Pick<ClaudeAccount, 'block' | 'lastResort' | 'retryAfterMs'> {
  const kind = str(p.blockKind);
  const block: AccountBlock | null = kind ? (BLOCKS.includes(kind) ? kind as AccountBlock : 'other') : p.limited === true ? 'other' : null;
  const window = block === 'quota-5h' ? rl.fiveH : block === 'quota-7d' ? rl.sevenD : null;
  const u = isObject(window) ? num(window.utilization) : null;
  const retry = num(p.retryAfter);
  return { block, lastResort: u !== null && u < 1, retryAfterMs: retry !== null && retry > now ? retry : null };
}

/**
 * The priority that moves a reserve key one place up (-1) or down (+1) in the
 * order the proxy uses them (higher first); null at the edge.
 */
export function keyMove(keys: ApiKey[], index: number, dir: -1 | 1): { name: string; priority: number } | null {
  const key = keys[index];
  const other = keys[index + dir];
  if (!key || !other) return null;
  return { name: key.name, priority: dir === -1 ? other.priority + 1 : other.priority - 1 };
}

/** A cap typed by a person: empty is «none», 1..99 is a cap, anything else is refused. */
export function capInput(text: string): number | null | 'invalid' {
  const t = text.trim();
  if (t === '') return null;
  const v = Math.round(Number(t));
  return Number.isFinite(v) && v >= 1 && v <= 99 && /^\d+$/.test(t) ? v : 'invalid';
}

/** The proxy's rules, or null when the answer is not them. */
export function readProxySettings(raw: unknown): ProxySettings | null {
  if (!isObject(raw) || typeof raw.proxyEnabled !== 'boolean') return null;
  return {
    proxyEnabled: raw.proxyEnabled,
    autoSwitch: raw.autoSwitch === true,
    notifications: raw.notifications !== false,
    rotationStrategy: str(raw.rotationStrategy) ?? 'sticky',
    rotationIntervalMin: num(raw.rotationIntervalMin) ?? 60,
    maxConcurrentPerAccount: num(raw.maxConcurrentPerAccount) ?? 8,
    serializeRequests: raw.serializeRequests === true,
    usageCap5h: num(raw.usageCap5h),
    usageCap7d: num(raw.usageCap7d),
    usageCapHoldMin: num(raw.usageCapHoldMin) ?? 10,
    usdEur: num(raw.usdEur) ?? 0.92,
    serializeDelayMs: num(raw.serializeDelayMs) ?? 200,
    commitTokenUsage: raw.commitTokenUsage === true,
    sessionMonitor: raw.sessionMonitor === true,
  };
}

interface Override { provider: string; until: number; hold: boolean; exhausted: boolean }

function overridesOf(gates: unknown, now: number): Override[] {
  if (!isObject(gates) || !Array.isArray(gates.overrides)) return [];
  return gates.overrides
    .filter(isObject)
    .map((o) => ({ provider: String(o.provider ?? ''), until: num(o.until) ?? 0, hold: o.hold === true, exhausted: o.exhausted === true }))
    .filter((o) => o.until > now);
}

/** Until when the background work is stopped by hand, ms epoch; null when it is not. */
export function backgroundHold(gates: unknown, now = Date.now()): number | null {
  const h = overridesOf(gates, now).filter((o) => o.hold);
  return h.length ? Math.max(...h.map((o) => o.until)) : null;
}

/** The hub's login words that mean the account cannot be read. */
const DEAD_LOGINS: readonly string[] = ['scaduto', 'spento', 'expired', 'off']; // allow-italian: the hub's wire values

/**
 * Codex and Muse as the hub measures them: every account the hub has, the one
 * in use first, with its windows, its pace, its login and the brake on its
 * provider. An account whose login died keeps its card: that is the news.
 */
export function meteredProviders(pace: unknown, gates: unknown, now = Date.now()): MeteredProvider[] {
  const rows = Array.isArray(pace) ? pace.filter(isObject) : [];
  const providers = isObject(gates) && isObject(gates.providers) ? gates.providers : {};
  const unlocks = overridesOf(gates, now).filter((o) => !o.hold && !o.exhausted);
  const out: MeteredProvider[] = [];
  for (const id of METERED_PROVIDERS) {
    const mine = rows.filter((r) => r.provider === id).sort((a, b) => Number(b.active === true) - Number(a.active === true));
    for (const row of mine) {
    const g = isObject(providers[id]) ? providers[id] as JsonObject : {};
    const five = isObject(row.fiveHour) ? num(row.fiveHour.used) : null;
    const until = unlocks.filter((o) => o.provider === id).map((o) => o.until);
    out.push({
      provider: id,
      account: str(row.account) ?? id,
      fiveH: five,
      week: num(row.used),
      weekResetsAtMs: num(row.resetsAt),
      pace: num(row.pace),
      stale: row.quotaStale === true,
      braked: g.state === 'frenato' || g.state === 'esaurito', // allow-italian: the hub's state values
      brakeReason: str(g.reason),
      brakedUntil: num(g.waitUntil),
      unlockedUntil: until.length ? Math.max(...until) : null,
      elapsedPct: num(row.elapsedPct),
      loginDead: DEAD_LOGINS.includes(String(row.login ?? '')),
      active: row.active === true,
    });
    }
  }
  return out;
}

/** The brake per class of work: the providers in the order they are tried, and today's pick. */
export function brakeClasses(gates: unknown): BrakeClass[] {
  if (!isObject(gates) || !isObject(gates.classes)) return [];
  const classes = gates.classes;
  return WORK_CLASSES.filter((id) => isObject(classes[id])).map((id) => {
    const c = classes[id] as JsonObject;
    return {
      id,
      order: Array.isArray(c.order) ? c.order.filter((x): x is string => typeof x === 'string') : [],
      go: c.go === true,
      provider: str(c.provider),
      reason: str(c.reason) ?? '',
    };
  });
}

/** Each provider's pace: the account in use, its week used against the week gone. */
export function paceLines(pace: unknown): PaceLine[] {
  const rows = Array.isArray(pace) ? pace.filter(isObject) : [];
  const seen = new Set<string>();
  const out: PaceLine[] = [];
  for (const r of [...rows].sort((a, b) => Number(b.active === true) - Number(a.active === true))) {
    const p = str(r.provider);
    const used = num(r.used);
    if (!p || used === null || seen.has(p)) continue;
    seen.add(p);
    out.push({ provider: p, account: str(r.account) ?? p, used, elapsedPct: num(r.elapsedPct), pace: num(r.pace) });
  }
  return out;
}

/**
 * How many accounts the view lists: the proxy's Claude accounts (switched-off
 * and expired ones included, they have a card) plus the metered providers the
 * hub reads. The row in the menu and the view's header both count with this,
 * from the same two answers, so they cannot disagree.
 */
export function accountCount(profiles: unknown, pace: unknown): number {
  const claude = isObject(profiles) && Array.isArray(profiles.profiles)
    ? profiles.profiles.filter((p) => isObject(p) && !!str(p.name)).length
    : 0;
  const rows = Array.isArray(pace) ? pace.filter(isObject) : [];
  const metered = rows.filter((r) => (METERED_PROVIDERS as readonly unknown[]).includes(r.provider)).length;
  return claude + metered;
}

/** The hot window of the account in use, and where a switch would go. */
export interface HotDecision {
  account: ClaudeAccount;
  window: 'week' | 'fiveH';
  pct: number;
  resetsAtMs: number | null;
  /** The next account the proxy could take: ready, on, highest priority. */
  switchTo: ClaudeAccount | null;
}

/**
 * THE DECISION AT THE TOP: the Claude account in use with a window at `hotAt`
 * or more, and the account a switch would move to. Null when nothing is hot.
 */
export function hotDecision(accounts: ClaudeAccount[], hotAt: number): HotDecision | null {
  const cur = accounts.find((a) => a.active);
  if (!cur) return null;
  const week = cur.week?.pct ?? -1;
  const five = cur.fiveH?.pct ?? -1;
  const onWeek = week >= five;
  const pct = onWeek ? week : five;
  if (pct < hotAt) return null;
  const switchTo = accounts
    .filter((a) => !a.active && a.state === 'ready')
    .sort((a, b) => b.priority - a.priority)[0] ?? null;
  return { account: cur, window: onWeek ? 'week' : 'fiveH', pct, resetsAtMs: (onWeek ? cur.week : cur.fiveH)?.resetsAtMs ?? null, switchTo };
}

/**
 * Whether Italian elides «al» before this number said aloud (all'1%, all'8%,
 * all'11%, all'80..89%). Only the article changes: the rest of the sentence is
 * the dictionary's.
 */
export function elidesArticle(n: number): boolean {
  return n === 1 || n === 8 || n === 11 || (n >= 80 && n <= 89);
}

/**
 * A reason the hub wrote, fit for the locale: the hub writes Italian with a
 * dot for decimals. In Italian the decimals take Topics' comma; in any other
 * locale the prose is not shown (null) and the view says it with its own words.
 */
export function hubProse(text: string | null, locale: string): string | null {
  if (!text || locale !== 'it') return null;
  return text.replace(/(\d)\.(\d)/g, '$1,$2');
}

/** One decimal in the locale's way: 2,9 in Italian, 2.9 in English. */
export function oneDecimal(n: number, locale: string): string {
  const s = n.toFixed(1);
  return locale === 'it' ? s.replace('.', ',') : s;
}

export type AccountCommand =
  | { kind: 'switch' | 'refresh' | 'archive'; name: string }
  | { kind: 'restore'; id: string }
  | { kind: 'priority'; name: string; priority: number }
  | { kind: 'enabled'; name: string; enabled: boolean }
  | { kind: 'cap'; name: string; fiveH: number | null; sevenD: number | null }
  | { kind: 'key'; name: string; priority?: number; disabled?: boolean }
  | { kind: 'setting'; patch: Partial<ProxySettings> }
  | { kind: 'unlock'; provider: MeteredProviderId; hours: number }
  | { kind: 'relock'; provider: MeteredProviderId }
  | { kind: 'hold'; hours: number }
  | { kind: 'release' };

export interface CommandRequest {
  path: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  body?: Record<string, unknown>;
}

/** Who the hub writes down as the author of an unlock or a stop. */
const BY = 'topics';

/**
 * The request behind each command. The account commands go to the Claude
 * proxy; the unlock, the background stop and the archive of an account to the
 * hub.
 */
export function commandRequest(c: AccountCommand): CommandRequest {
  const sb = (p: string) => `/api/switchboard/${p}`;
  switch (c.kind) {
    case 'switch': case 'refresh':
      return { path: sb(c.kind), method: 'POST', body: { name: c.name } };
    // Not the proxy's `remove`, which deletes the login for good: the hub moves the
    // account's files to an archive, so a banned or retired account can come back.
    case 'archive': return { path: '/api/hub/accounts/archive', method: 'POST', body: { name: c.name } };
    case 'restore': return { path: '/api/hub/accounts/restore', method: 'POST', body: { id: c.id } };
    case 'priority': return { path: sb('priority'), method: 'POST', body: { name: c.name, priority: c.priority } };
    case 'enabled': return { path: sb('account-enabled'), method: 'POST', body: { name: c.name, enabled: c.enabled } };
    case 'cap': return { path: sb('account-cap'), method: 'POST', body: { name: c.name, fiveH: c.fiveH, sevenD: c.sevenD } };
    case 'key': {
      const body: Record<string, unknown> = { name: c.name };
      if (c.priority !== undefined) body.priority = c.priority;
      if (c.disabled !== undefined) body.disabled = c.disabled;
      return { path: sb('api-profiles'), method: 'PATCH', body };
    }
    case 'setting': return { path: sb('settings'), method: 'POST', body: { ...c.patch } };
    case 'unlock': return { path: '/api/hub/override', method: 'POST', body: { provider: c.provider, hours: c.hours, by: BY, reason: 'sbloccato da Topics' } }; // allow-italian: the hub's log reads Italian
    case 'relock': return { path: `/api/hub/override?provider=${encodeURIComponent(c.provider)}`, method: 'DELETE' };
    case 'hold': return { path: '/api/hub/hold', method: 'POST', body: { hours: c.hours, by: BY, reason: 'fermati da Topics' } }; // allow-italian: the hub's log reads Italian
    case 'release': return { path: '/api/hub/hold', method: 'DELETE' };
  }
}
