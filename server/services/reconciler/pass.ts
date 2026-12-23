/**
 * The one pass (KANBAN-RECON-01, 02): read the state of every open card of the
 * boards that switched the reconciler on, decide one step, and either record it
 * (`shadow`) or perform it once (`on`). It reacts to state, never to events.
 */
import { decide, effectState, RETRY_BUSY_MS, RETRY_UNREADABLE_MS } from "./decide";
import { compare, observe } from "./compare";
import type { Ledger } from "./ledger";
import type { ActionKey, CardFacts, Decision, EffectPort } from "./types";

/** How long an accepted request may stay invisible in the state before it is asked again. */
export const EFFECT_GRACE_MS = 15 * 60_000;
export const FAILED_RETRY_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 3;
/** A read that hangs counts as a read that failed. */
export const READ_TIMEOUT_MS = 90_000;

export interface FactsPort {
  /** Open cards of one board. */
  openCards(projectId: string): string[];
  /** `null` = the card does not exist any more. Must not write anything. */
  read(cardId: string): Promise<CardFacts | null>;
}

export interface PassDeps {
  ledger: Ledger;
  facts: FactsPort;
  /** Absent = this installation cannot act, and `on` behaves as `shadow`. */
  effects?: EffectPort;
  /** Only the primary server reconciles. */
  isActive(): boolean;
  now?: () => number;
  log?: (line: string) => void;
  readTimeoutMs?: number;
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

export function createReconcilerPass(deps: PassDeps) {
  const { ledger, facts } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  let running: Promise<void> | null = null;

  /** Settles what earlier passes left open, then acts on the current state at most once. */
  async function actOn(f: CardFacts, effects: EffectPort): Promise<Decision> {
    const at = now();
    const hold = (reason: string, after = RETRY_BUSY_MS): Decision => ({ kind: "wait", reason, resumeAt: at + after });
    const absent: ActionKey[] = [];
    for (const row of ledger.openActions(f.cardId)) {
      const state = effectState(row, f);
      if (state === "present") { ledger.settle(row, "done", at); continue; }
      if (state === "in_flight") return hold(`${row.step} is in progress`);
      if (state === "unknown") {
        const read = decide(f, at);
        const why = read.kind === "wait" && read.reason.startsWith("cannot read") ? read.reason : `cannot tell whether ${row.step} already happened`;
        return hold(why, RETRY_UNREADABLE_MS);
      }
      if (row.state === "sent" && at - row.updatedAt < EFFECT_GRACE_MS) return hold(`${row.step} was requested, waiting to see it`);
      if (row.state === "failed" && at - row.updatedAt < FAILED_RETRY_MS) return hold(`${row.step} failed, trying again later`, FAILED_RETRY_MS);
      absent.push(row);
    }

    const d = decide(f, at);
    const key: ActionKey | null = d.kind === "act" ? { cardId: f.cardId, step: d.step, commit: d.commit, round: d.round } : null;
    // The state no longer asks for these: they are not to be redone.
    for (const row of absent) {
      const wanted = key && row.cardId === key.cardId && row.step === key.step && row.commit === key.commit && row.round === key.round;
      // An unreadable fact gives "wait" without saying the step is gone: keep it open.
      if (!wanted && !(d.kind === "wait" && d.reason.startsWith("cannot read"))) ledger.settle(row, "dropped", at);
    }
    if (d.kind !== "act" || !key) return d;

    const prior = ledger.action(key);
    const person = (reason: string): Decision => ({ kind: "person", reason, resumeAt: at + 24 * 60 * 60_000 });
    if (prior && prior.state !== "dropped" && prior.attempts >= MAX_ATTEMPTS) return person(`${d.step} was tried ${prior.attempts} times with no effect`);
    // The card too: an effect that closes it takes it out of the open list, and a restart must still find its key.
    ledger.saveCard(f.cardId, f.projectId, d, JSON.stringify(observe(f)), at);
    // The key is committed BEFORE the effect: a crash between the two is found on the next pass.
    if (!ledger.claim(key, at)) return person(`${d.step} was already done once and the state asks for it again`);
    try {
      await effects.perform(key, d.reason);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      ledger.settle(key, "failed", now(), why);
      return hold(`${d.step} failed: ${why}`, FAILED_RETRY_MS);
    }
    ledger.settle(key, "sent", now());
    return d;
  }

  async function reconcileCard(cardId: string, projectId: string, acting: boolean): Promise<void> {
    const prev = ledger.card(cardId);
    let f: CardFacts | null;
    try { f = await within(facts.read(cardId), deps.readTimeoutMs ?? READ_TIMEOUT_MS); }
    catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      ledger.saveCard(cardId, projectId, { kind: "wait", reason: `cannot read the card: ${why}`, resumeAt: now() + RETRY_UNREADABLE_MS }, prev?.observed ?? "{}", now());
      return;
    }
    if (!f) { ledger.forgetCard(cardId); return; }
    let decision: Decision;
    if (acting && deps.effects) {
      // The role may have moved while the facts were read.
      if (!deps.isActive()) return;
      decision = await actOn(f, deps.effects);
    } else {
      if (prev) for (const d of compare(prev, f, now())) ledger.recordDivergence(d, now());
      decision = decide(f, now());
    }
    const closed = f.status === "done" || f.archived;
    if (closed && ledger.openActions(cardId).length === 0) ledger.forgetCard(cardId);
    else ledger.saveCard(cardId, projectId, decision, JSON.stringify(observe(f)), now());
  }

  async function pass(): Promise<void> {
    if (!deps.isActive()) return;
    for (const board of ledger.activeBoards()) {
      let ids: string[];
      try {
        // Cards seen last time are read once more, to see how they left.
        ids = [...new Set([...facts.openCards(board.projectId), ...ledger.cardIds(board.projectId)])];
      } catch (err) { log(`[reconciler] board ${board.projectId} not read: ${String(err)}`); continue; }
      for (const id of ids) {
        try { await reconcileCard(id, board.projectId, board.mode === "on"); }
        catch (err) { log(`[reconciler] card ${id.slice(0, 8)}: ${String(err)}`); }
      }
    }
  }

  /** Two callers share one pass: it never runs twice at once. */
  return function run(): Promise<void> {
    running ??= pass().finally(() => { running = null; });
    return running;
  };
}
