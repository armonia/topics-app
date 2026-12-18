// provider-hold.ts — ONE shared answer to "is the model provider worth calling
// right now?", for every clock in the server that would otherwise find out on
// its own, at its own price.
//
// Measured 2026-09-04: the Claude plan's five-hour window hit 100% at ~13:00Z
// with eight agents and the person's chats on one account. For the next three
// hours every turn - agent or chat - burned 27 retries over 27 minutes, ended
// on "API 429", was resumed, and burned them again; the dispatcher kept
// starting new cards into the same wall, and the resume sweep kept resending
// into it too. The wall had a published end (`resets_at`, 15:49Z) that nobody
// asked for.
//
// This module is the memo. The native runtime writes it when a 429 lines up
// with an exhausted usage window (`usage-window.ts`); the dispatcher's tick and
// the resume sweep read it and wait; a successful round clears it early. It is
// process-local in memory (the account is one, the server is one) and, once
// `configureProviderHoldStore` is called, mirrored on disk: a hot reload in
// the middle of a spent window used to forget the memo, and the next process
// started its cards and its resume sweep straight into the same wall, paying
// the 27 retries again before it learnt what the one before it already knew.

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DispatchBrake, PlanUsage, PlanUsageWindow, ProviderHold, UsageWindowKind } from "../../shared/provider-hold";
import { currentFiveHour } from "../usage/quota-readings";
import { PLAN_CLIENT_MARGIN_AT, PLAN_DISPATCH_HOLD_AT, providerHoldKey, readDeclaredReset } from "../../shared/provider-hold";
import { anthropicBaseUrl } from "../providers/native/base-url";
import { deviceTimeZone } from "./device-time-zone";
export type { PlanUsage, ProviderHold, UsageWindowKind };

/**
 * One hold per provider key ("claude", "codex", …): each hits its own wall on
 * its own plan, so a spent Codex month must not wait for, or be waited on by,
 * a spent Claude window. "claude" is what every caller that does not name a
 * key means — the native runtime and the resume sweep only ever talk about
 * the Claude account, so their calls stay unchanged by this being a map.
 */
const DEFAULT_KEY = "claude";
/**
 * THE WALL ONLY THE BOARD OBEYS. An error that declares its reset while Claude's
 * accounts are spent but the reserve is left (`holdFromDeclaredReset`) keeps the
 * dispatcher's cards waiting for the reset, and nothing else: the reserve is the
 * person's, who may confirm it from a live chat, so no chat, wake, resend or
 * banner reads this key. Same device as `CLOUD_HOLD_KEY`: a key of its own.
 */
export const BOARD_HOLD_KEY = "claude-board";
const holds = new Map<string, ProviderHold>();
/** Fires on the Claude hold only: it is the one the status-bar banner and the
 *  resume sweep were built to show. A held Codex is read by the dispatcher
 *  and the automatic classifier, not announced to open chats. */
const listeners = new Set<(hold: ProviderHold | null) => void>();
/** Where the memo is mirrored; null until the server names the file. */
let storePath: string | null = null;

function persist(): void {
  if (!storePath) return;
  try {
    if (holds.size > 0) {
      mkdirSync(dirname(storePath), { recursive: true });
      writeFileSync(storePath, JSON.stringify(Object.fromEntries(holds)));
    } else if (existsSync(storePath)) {
      unlinkSync(storePath);
    }
  } catch {
    // The mirror is a convenience across restarts, never a reason to fail the
    // hold itself: the in-memory memo stays authoritative for this process.
  }
}

function isValidHold(raw: unknown): raw is ProviderHold {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Partial<ProviderHold>;
  return typeof r.untilMs === "number" && typeof r.reason === "string"
    && (r.window === "five_hour" || r.window === "seven_day" || r.window === "usage_limit" || r.window === "api-down");
}

/**
 * Name the file the hold is mirrored in, and adopt whatever a previous
 * process left there if it has not ended yet. Returns the Claude hold
 * restored if there is one, else any other provider's, else null. An expired
 * entry is dropped, not adopted; the legacy single-hold file (no provider
 * keys, just the hold itself) is read as Claude's.
 */
export function configureProviderHoldStore(path: string, nowMs: number = Date.now()): ProviderHold | null {
  storePath = path;
  try {
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const entries: Array<[string, unknown]> = typeof (raw as { untilMs?: unknown }).untilMs === "number"
      ? [[DEFAULT_KEY, raw]]
      : Object.entries(raw);
    let reported: ProviderHold | null = null;
    let anyKept = false;
    for (const [key, value] of entries) {
      if (!isValidHold(value) || value.untilMs <= nowMs) continue;
      anyKept = true;
      const existing = holds.get(key);
      if (existing && existing.untilMs >= value.untilMs) continue;
      const hold: ProviderHold = {
        untilMs: value.untilMs, window: value.window, reason: value.reason,
        sinceMs: typeof value.sinceMs === "number" ? value.sinceMs : nowMs,
      };
      holds.set(key, hold);
      if (key === DEFAULT_KEY) {
        reported = hold;
        for (const cb of listeners) { try { cb(hold); } catch { /* a listener's failure is its own */ } }
      } else if (!reported) {
        reported = hold;
      }
    }
    if (!anyKept) { unlinkSync(path); return null; }
    persist();
    return reported;
  } catch {
    try { unlinkSync(path); } catch { /* nothing to remove */ }
    return null;
  }
}

/** Tests only: forget the file and the outage seen so far, so one test's
 *  state does not reach the next.
 * @internal
 */
export function resetProviderHoldStore(): void {
  storePath = null;
  outage.expired = 0;
  outage.heldUntilMs = 0;
  outage.lastAnswerMs = 0;
}

/** The hold in force at `nowMs` for this provider key, or null: an expired
 *  hold is forgotten. Defaults to "claude", the one every caller that
 *  predates multi-provider holds meant. */
export function providerHold(nowMs: number = Date.now(), key: string = DEFAULT_KEY): ProviderHold | null {
  const hold = holds.get(key);
  if (hold && hold.untilMs <= nowMs) { holds.delete(key); return null; }
  return hold ?? null;
}

/** Whether a runtime PROVIDER (not a hold key) is under a wall right now — the
 *  question the dispatcher and the automatic classifier actually ask, since
 *  they know provider ids like "claude-code" or "codex", not hold keys. */
export function isProviderHeld(provider: string, nowMs: number = Date.now()): boolean {
  return providerHold(nowMs, runtimeHoldKey(provider)) != null;
}

/** The hold key of a runtime provider: its plan's key ("claude", "codex"),
 *  else one of its own for a provider on a plan of its own (muse). Prefixed:
 *  the metered `claude` SDK provider is not the Claude plan, and a bare name
 *  would read the plan's hold. */
function runtimeHoldKey(provider: string): string {
  return providerHoldKey(provider) ?? `runtime:${provider}`;
}

/**
 * HOW LONG A FAILED BILLING HOLDS A PROVIDER. A 402 does not heal by waiting a
 * few seconds, and nobody publishes when it will: an hour keeps the fallback
 * and new chats off it, then the next turn sent there is the probe. A turn it
 * answers lifts the hold at once (`clearRuntimeHold`).
 */
export const BILLING_HOLD_MS = 60 * 60_000;

/** Hold `provider` after its API refused a turn for billing (HTTP 402). */
export function holdForBillingFailure(provider: string, nowMs: number = Date.now()): ProviderHold {
  return setProviderHold({
    untilMs: nowMs + BILLING_HOLD_MS,
    window: "usage_limit",
    reason: `${provider}: billing failed (HTTP 402)`,
    provider: runtimeHoldKey(provider),
  }, nowMs);
}

/** A turn on `provider` was answered: a billing hold on a provider with a
 *  plan of its own is gone. Claude and Codex holds have their own readers of
 *  the plan's windows and are not lifted from here. */
export function clearRuntimeHold(provider: string): void {
  if (providerHoldKey(provider) != null) return;
  clearProviderHold(runtimeHoldKey(provider));
}

/**
 * Record a hold for `hold.provider` (default "claude"). A later end replaces
 * an earlier one; a shorter one does not shorten a hold already in force (two
 * sessions reading the same window in a different second must not flap the
 * fleet) — independently per provider.
 */
export function setProviderHold(hold: { untilMs: number; window: UsageWindowKind; reason: string; provider?: string }, nowMs: number = Date.now()): ProviderHold {
  const key = hold.provider ?? DEFAULT_KEY;
  const active = providerHold(nowMs, key);
  if (active && active.untilMs >= hold.untilMs) return active;
  const next: ProviderHold = { untilMs: hold.untilMs, window: hold.window, reason: hold.reason, sinceMs: nowMs };
  holds.set(key, next);
  persist();
  if (key === DEFAULT_KEY) {
    for (const cb of listeners) { try { cb(next); } catch { /* a listener's failure is its own */ } }
  }
  return next;
}

/**
 * The hold a turn's error text asks for when it declares its own reset
 * (`readDeclaredReset`), or null when it declares none or the instant is past.
 * The plan is spent and the error says until when: a card that met it waits for
 * that hour instead of retrying into the same wall (19/11: the reserve stop of the
 * account engine read as a plain provider error, four attempts, card in backlog).
 */
export function holdFromDeclaredReset(text: string | null | undefined, nowMs: number = Date.now()): { untilMs: number; window: UsageWindowKind; reason: string } | null {
  const untilMs = readDeclaredReset(text);
  if (untilMs == null || untilMs <= nowMs) return null;
  return { untilMs, window: "usage_limit", reason: "il piano è esaurito" }; // allow-italian: task queue reason
}

/** The provider accepted a request: whatever the memo said, the wall for
 *  `provider` (default "claude") is gone. */
export function clearProviderHold(provider: string = DEFAULT_KEY): void {
  if (!holds.has(provider)) return;
  holds.delete(provider);
  persist();
  if (provider === DEFAULT_KEY) {
    for (const cb of listeners) { try { cb(null); } catch { /* idem */ } }
  }
}

/**
 * HOW LONG AN API OUTAGE HOLDS, counted from the last retry that saw it.
 *
 * Longer than the gap between two retries of a request that hangs (six
 * minutes on 25/09, 02:06-02:30Z), so one blackout reads as one hold. Short
 * enough that, once no CLI is retrying any more, the next sweep sends one
 * resend that probes the API again. Doubled for every hold the outage
 * outlives, up to `API_DOWN_HOLD_MAX_MS`.
 */
export const API_DOWN_HOLD_MS = 10 * 60_000;

/**
 * The longest an outage holds past its last retry. Each probe that meets the
 * API still down is a copy of the message in the chat, and at a fixed ten
 * minutes a 5xx blackout of three hours made one every quarter of an hour. An
 * hour is also the longest the resume and the board wait past an API that is
 * back, when no running child hears it first and lifts the hold.
 */
export const API_DOWN_HOLD_MAX_MS = 60 * 60_000;

/**
 * The outage as this process saw it: how many api-down holds ran out with the
 * API still down, when the last one was due to end, and when a child last got
 * an answer. Memory only: after a reload the horizon starts over at ten
 * minutes, and a hold restored from disk keeps its own end.
 */
const outage = { expired: 0, heldUntilMs: 0, lastAnswerMs: 0 };

/**
 * The API is not answering Claude's requests: the CLI said so with a
 * `system/api_retry` line (card e30f35e4). Holds the resume sweep and the
 * dispatcher like a spent window, since a resend now would only wait in the
 * same blackout; each retry pushes the horizon on. A retry after the last
 * outage hold ran out, with no answer in between, means the resend it let
 * through met the API still down: the next horizon doubles. A spent plan
 * window in force is left as it is: it is the longer wall, and lifting it is
 * not ours to do.
 */
export function holdForApiDown(nowMs: number = Date.now()): ProviderHold {
  const active = providerHold(nowMs);
  if (active && active.window !== "api-down") return active;
  if (!active && outage.heldUntilMs > 0) outage.expired++;
  outage.heldUntilMs = nowMs + Math.min(API_DOWN_HOLD_MS * 2 ** outage.expired, API_DOWN_HOLD_MAX_MS);
  return setProviderHold({ untilMs: outage.heldUntilMs, window: "api-down", reason: "l'API di Claude non risponde" }, nowMs);
}

/** A child got an answer from the API: an outage hold is over, and the next
 *  one starts at the short horizon. Any other hold stays, a streamed answer
 *  says nothing about the plan's windows. */
export function liftApiDownHold(nowMs: number = Date.now()): void {
  outage.expired = 0;
  outage.heldUntilMs = 0;
  outage.lastAnswerMs = nowMs;
  if (providerHold(nowMs)?.window === "api-down") clearProviderHold();
}

/** When a child last got an answer from the API, in this process; 0 if none
 *  has since it started. */
export function lastApiAnswerMs(): number {
  return outage.lastAnswerMs;
}

/** Called on every change to the Claude hold, with the new hold or null when
 *  it is lifted (see the `listeners` comment above for why only Claude's). */
export function onProviderHold(cb: (hold: ProviderHold | null) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

// ─────────────────────────────────────────────────────────────────────────
// HOW FULL THE WINDOW IS, which is a different question from "is it spent".
//
// The hold answers "the wall is here, wait until this time". This answers "how
// close is the wall", and it is the question a subscription plan actually
// poses: the constraint is not the dollar, it is the five-hour window. The CLI
// publishes it on every turn (`rate_limit_event`) and the usage endpoint
// publishes it whenever the retry loop already asks; both write here, so the
// status bar and the dispatcher read one number instead of two.
//
// Not persisted, unlike the hold: a reading is re-observed within minutes of
// any turn, and a stale percentage on disk would brake a fleet on a window that
// has since reset.

let usage: PlanUsage | null = null;
const usageListeners = new Set<(usage: PlanUsage | null) => void>();

/** A window past its own reset is not a reading any more: it drops out. */
function live(w: PlanUsageWindow | null, nowMs: number): PlanUsageWindow | null {
  if (!w) return null;
  if (w.resetsAtMs != null && w.resetsAtMs <= nowMs) return null;
  return w;
}

/**
 * Whether Claude's requests go through the account rotation on this machine
 * (a base URL on loopback, `base-url.ts`): then the window that decides is the
 * one of the account the rotation will pick, not the Keychain login's. Read at
 * most once a minute: the dispatcher asks for every card at every tick.
 */
function baseUrlOnLoopback(): boolean {
  try {
    const host = new URL(anthropicBaseUrl()).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch { return false; }
}
let rotationProbe: () => boolean = baseUrlOnLoopback;
let rotationCache: { atMs: number; value: boolean } | null = null;
const ROTATION_PROBE_TTL_MS = 60_000;

function behindRotation(nowMs: number): boolean {
  if (rotationCache && Math.abs(nowMs - rotationCache.atMs) < ROTATION_PROBE_TTL_MS) return rotationCache.value;
  let value = false;
  try { value = rotationProbe(); } catch { /* unreadable: no rotation */ }
  rotationCache = { atMs: nowMs, value };
  return value;
}

/** Tests only: say whether the rotation is in front of the API (null puts the real probe back). */
export function setRotationProbeForTests(probe: (() => boolean) | null): void {
  rotationProbe = probe ?? baseUrlOnLoopback;
  rotationCache = null;
}

/** The reading in force at `nowMs`, or null once both windows have reset. */
export function planUsage(nowMs: number = Date.now()): PlanUsage | null {
  const base = memoUsage(nowMs);
  // The window of the account Topics reads (the quota history, the same
  // reading `/api/quota-readings` serves) wins when it is newer than the memo.
  // The memo is fed by turns only: a fleet running on the CLI left it empty
  // while the account was at 56%, and the early stop never saw it.
  // Behind the rotation the history always wins: it is the one source that
  // knows every account, and the memo is whichever account served last.
  const rotating = behindRotation(nowMs);
  const hist = currentFiveHour(nowMs, undefined, undefined, rotating);
  if (!hist || (!rotating && base?.fiveHour && base.observedAtMs >= hist.observedAtMs)) return base;
  return { fiveHour: { utilization: hist.utilization, resetsAtMs: hist.resetsAtMs }, sevenDay: base?.sevenDay ?? null, observedAtMs: Math.max(hist.observedAtMs, base?.observedAtMs ?? 0) };
}

function memoUsage(nowMs: number): PlanUsage | null {
  if (!usage) return null;
  const fiveHour = live(usage.fiveHour, nowMs);
  const sevenDay = live(usage.sevenDay, nowMs);
  if (!fiveHour && !sevenDay) { usage = null; return null; }
  if (fiveHour === usage.fiveHour && sevenDay === usage.sevenDay) return usage;
  usage = { fiveHour, sevenDay, observedAtMs: usage.observedAtMs };
  return usage;
}

/**
 * Record a reading. The newest wins, whatever it says: unlike the hold there is
 * no "longer wall wins" here, because a window that reset genuinely goes back
 * to nearly empty and a memo that only ever climbs would brake forever.
 */
export function recordPlanUsage(next: Omit<PlanUsage, "observedAtMs">, nowMs: number = Date.now()): PlanUsage {
  usage = { fiveHour: next.fiveHour, sevenDay: next.sevenDay, observedAtMs: nowMs };
  for (const cb of usageListeners) { try { cb(usage); } catch { /* a listener's failure is its own */ } }
  return usage;
}

/** Called on every recorded reading. */
export function onPlanUsage(cb: (usage: PlanUsage | null) => void): () => void {
  usageListeners.add(cb);
  return () => { usageListeners.delete(cb); };
}

/** Tests only: the memo is process-global, so one file's reading would reach the next. */
export function clearPlanUsage(): void {
  if (!usage) return;
  usage = null;
  for (const cb of usageListeners) { try { cb(null); } catch { /* idem */ } }
}

/**
 * When a hold ends, in the machine's local time: HH:MM while it ends today,
 * DD/MM HH:MM when it does not.
 *
 * The hour alone was the whole label, and an hour alone cannot tell six hours
 * from six days apart. Measured on 2026-09-17: `provider-hold.json` carried
 * `{"codex":{"untilMs":1789821900000}}`, written on 13/09 at 17:39 and ending
 * on 19/09 at 14:45, while the log repeated "resumes at 14:45" 43 times between
 * 13/09T15:38 and 16/09T22:28. Every one of those lines read like "later this
 * afternoon", and the board dispatches every card through that provider.
 */
export function holdUntilLabel(hold: Pick<ProviderHold, "untilMs">, nowMs: number = Date.now()): string {
  const until = new Date(hold.untilMs);
  // The zone is passed explicitly: the process-wide one is cached at first use
  // and goes stale when the device crosses a border (see device-time-zone.ts).
  const timeZone = deviceTimeZone();
  const time = until.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", timeZone });
  const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone });
  if (day(until) === day(new Date(nowMs))) return time;
  return `${until.toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit", timeZone })} ${time}`;
}

/**
 * Past this, a hold is not a window rotating: it is a plan that is spent, and
 * the queue behind it needs a person, not more patience.
 *
 * Twenty-four hours, because that is the first duration no reset explains. The
 * Claude plan's short window is five hours; the one wall that legitimately
 * reaches days is a seven-day window at 100%, and that is precisely the case
 * this threshold exists to surface - waiting it out silently means a board
 * whose `dispatch_model` points at that provider dispatches nothing for days
 * while its cards say "in coda".
 */
export const HOLD_ASKS_A_PERSON_MS = 24 * 60 * 60 * 1000;

/** Is this hold long enough that it should be a question instead of a wait? */
export function holdAsksAPerson(hold: Pick<ProviderHold, "untilMs">, nowMs: number = Date.now()): boolean {
  return hold.untilMs - nowMs > HOLD_ASKS_A_PERSON_MS;
}

/**
 * Until when a person lifted Claude's early stop («Togli il freno a Claude»,
 * HUBBR-20), or null. The early stop is Topics' own margin
 * (`PLAN_DISPATCH_HOLD_AT`, and the client margin `PLAN_CLIENT_MARGIN_AT`), not
 * the plan's wall: lifting it lets the cards start up to the window's real
 * limit, where the hold takes over. It lasts until the reset of the window in
 * force when it was lifted, an instant fixed at the lift: keyed to the reset
 * as later readings report it, the lift was undone by the next reading that
 * moved it by a minute. The next window brakes again on its own. Kept in
 * memory only: a restart puts the margin back, which is the safe side.
 */
let earlyStopLiftedUntil: number | null = null;

/**
 * Claude's early stop in force at `nowMs`: the five-hour window at `atPct`
 * (`PLAN_DISPATCH_HOLD_AT` by default) or more with its reset still ahead,
 * unless a person lifted it for this window. The dispatcher, the automatic
 * picker and the chip all ask this, so the three never disagree about the margin.
 */
export function claudeEarlyStop(nowMs: number = Date.now(), atPct: number = PLAN_DISPATCH_HOLD_AT): { utilization: number; resetsAtMs: number } | null {
  const five = planUsage(nowMs)?.fiveHour;
  if (!five || five.utilization < atPct || five.resetsAtMs == null || five.resetsAtMs <= nowMs) return null;
  if (earlyStopLiftedUntil != null && nowMs < earlyStopLiftedUntil) return null;
  return { utilization: five.utilization, resetsAtMs: five.resetsAtMs };
}

/**
 * Lift Claude's early stop for the current five-hour window: the 90% stop and
 * the 70% client margin alike. Returns false when there is no margin to lift:
 * a hold (a spent window, a plan limit, an API outage) is the provider's wall,
 * and starting cards into it only burns retries.
 */
export function liftClaudeEarlyStop(nowMs: number = Date.now()): boolean {
  if (providerHold(nowMs, DEFAULT_KEY)) return false;
  const stop = claudeEarlyStop(nowMs, Math.min(PLAN_CLIENT_MARGIN_AT, PLAN_DISPATCH_HOLD_AT));
  if (!stop) return false;
  earlyStopLiftedUntil = stop.resetsAtMs;
  return true;
}

/** Tests only: put the margin back. */
export function resetClaudeEarlyStopLift(): void {
  earlyStopLiftedUntil = null;
}

/**
 * WHO THE DISPATCHER KEEPS IN TODO, provider by provider, by the same rule as
 * `taskPlanWait` in the dispatcher: a hold in force for that provider, or
 * Claude's five-hour window at `PLAN_DISPATCH_HOLD_AT` or more with its reset
 * still ahead (the early stop, Claude only: only Claude's plan reports the
 * window). The board's chip reads this, so it never names a brake the
 * dispatcher is not applying.
 */
export function dispatchBrakes(nowMs: number = Date.now()): DispatchBrake[] {
  const out: DispatchBrake[] = [];
  const usage = planUsage(nowMs);
  const claude = providerHold(nowMs, DEFAULT_KEY) ?? providerHold(nowMs, BOARD_HOLD_KEY);
  if (claude) {
    const read = claude.window === "five_hour" ? usage?.fiveHour : claude.window === "seven_day" ? usage?.sevenDay : null;
    out.push({ provider: "claude", window: claude.window, utilization: read?.utilization ?? null, untilMs: claude.window === "api-down" ? null : claude.untilMs });
  } else {
    // The 90% stop, else the client margin: the dispatcher holds a card at
    // either, so the chip names it and a person can lift it.
    const five = claudeEarlyStop(nowMs) ?? claudeEarlyStop(nowMs, PLAN_CLIENT_MARGIN_AT);
    if (five) out.push({ provider: "claude", window: "five_hour", utilization: five.utilization, untilMs: five.resetsAtMs, liftable: true });
  }
  const codex = providerHold(nowMs, "codex");
  if (codex) out.push({ provider: "codex", window: codex.window, utilization: null, untilMs: codex.window === "api-down" ? null : codex.untilMs });
  return out;
}
