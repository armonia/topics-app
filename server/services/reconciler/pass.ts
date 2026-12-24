/**
 * The one pass (KANBAN-RECON-01, 02): read the state of every open card of the
 * boards that switched the reconciler on, decide one step, and either record it
 * (`shadow`) or perform it once (`on`). It reacts to state, never to events.
 */
import { decide, effectState, RETRY_BUSY_MS, RETRY_UNREADABLE_MS } from "./decide";
import { compare, observe } from "./compare";
import type { Ledger } from "./ledger";
import type { ActionKey, CardFacts, Decision, EffectPort, ReadyPull } from "./types";

/** How long an accepted request may stay invisible in the state before it is asked again. */
export const EFFECT_GRACE_MS = 15 * 60_000;
export const FAILED_RETRY_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 3;
/** A merge is retried this many times on one commit, no closer than `MERGE_RETRY_MS` (KANBAN-RECON-07). */
export const MERGE_MAX_ATTEMPTS = 6;
export const MERGE_RETRY_MS = 10 * 60_000;
/** A card that stands still this long gets its reason written on it: with a 10 minute pass, within 30. */
export const EXPLAIN_AFTER_MS = 10 * 60_000;
const GAVE_UP = "gave_up: ";
/** A read that hangs counts as a read that failed. */
export const READ_TIMEOUT_MS = 90_000;

export interface FactsPort {
  /** Open cards of one board. */
  openCards(projectId: string): string[];
  /** `null` = the card does not exist any more. Must not write anything. */
  read(cardId: string): Promise<CardFacts | null>;
  /** Ready pull requests no card carries; `null` = cannot tell, keep the last list. */
  openPulls?(projectId: string): Promise<ReadyPull[] | null>;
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
      if (state === "moot") { ledger.settle(row, "dropped", at); continue; }
      if (state === "in_flight") return { ...hold(`${row.step} is in progress`), busy: true } as Decision;
      if (state === "unknown") {
        const read = decide(f, at);
        const why = read.kind === "wait" && read.reason.startsWith("cannot read") ? read.reason : `cannot tell whether ${row.step} already happened`;
        return hold(why, RETRY_UNREADABLE_MS);
      }
      if (row.state === "sent" && at - row.updatedAt < EFFECT_GRACE_MS) return hold(`${row.step} was requested, waiting to see it`);
      const retry = row.step === "merge" || row.step === "rerun_ci" ? MERGE_RETRY_MS : FAILED_RETRY_MS;
      if (row.state === "failed" && at - row.updatedAt < retry) return hold(`${row.step} failed, trying again later`, retry);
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
    const person = (reason: string): Decision => ({ kind: "person", reason, resumeAt: at + 24 * 60 * 60_000 });
    // A merge already given up on this commit stays given up until somebody asks for the land again.
    if (f.status === "review" && f.commit && !(d.kind === "act" && d.step === "close")) {
      const merge: ActionKey = { cardId: f.cardId, step: "merge", commit: f.commit, round: 0 };
      const note = ledger.action(merge)?.note;
      if (note?.startsWith(GAVE_UP)) {
        if (!f.policy.landRequested) return person(note.slice(GAVE_UP.length));
        ledger.reset(merge);
      }
    }
    if (d.kind !== "act" || !key) return d;
    if (effects.can && !effects.can(d.step, f)) return hold(`the next step is ${d.step}, left to the existing automation`);

    const prior = ledger.action(key);
    // Dropped rows of a merge still count: a card sent back and forth on one commit must reach the cap.
    const counts = !!prior && (d.step === "merge" || prior.state !== "dropped");
    if (counts && prior.attempts >= (d.step === "merge" ? MERGE_MAX_ATTEMPTS : MAX_ATTEMPTS)) {
      if (d.step !== "merge") return person(`${d.step} was tried ${prior.attempts} times with no effect`);
      const why = `merge was tried ${prior.attempts} times with no effect${f.landFailure ? `: ${f.landFailure}` : ""}`;
      await effects.giveUp?.(key, why);
      ledger.settle(key, "dropped", at, GAVE_UP + why);
      return person(why);
    }
    // The card too: an effect that closes it takes it out of the open list, and a restart must still find its key.
    ledger.saveCard(f.cardId, f.projectId, d, JSON.stringify(observe(f)), at);
    // The key is committed BEFORE the effect: a crash between the two is found on the next pass.
    if (!ledger.claim(key, at)) return person(`${d.step} was already done once and the state asks for it again`);
    try {
      await effects.perform(key, d.reason);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      ledger.settle(key, "failed", now(), why);
      return hold(`${d.step} failed: ${why}`, d.step === "merge" ? MERGE_RETRY_MS : FAILED_RETRY_MS);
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
    const effects = acting ? deps.effects : undefined;
    if (effects) {
      // The role may have moved while the facts were read.
      if (!deps.isActive()) return;
      decision = await actOn(f, effects);
    } else {
      if (prev) for (const d of compare(prev, f, now())) ledger.recordDivergence(d, now());
      decision = decide(f, now());
    }
    const closed = f.status === "done" || f.archived;
    if (closed && ledger.openActions(cardId).length === 0) { ledger.forgetCard(cardId); return; }
    const saved = ledger.saveCard(cardId, projectId, decision, JSON.stringify(observe(f)), now());
    if (!effects?.explain || (saved.kind !== "wait" && saved.kind !== "person") || (saved.kind === "wait" && saved.busy)) return;
    if (now() - ledger.card(cardId)!.since >= EXPLAIN_AFTER_MS) await effects.explain(cardId, saved);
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
      if (!facts.openPulls) continue;
      try {
        const pulls = await within(facts.openPulls(board.projectId), deps.readTimeoutMs ?? READ_TIMEOUT_MS);
        if (pulls) ledger.savePulls(board.projectId, pulls, now());
      } catch (err) { log(`[reconciler] pull requests of ${board.projectId} not read: ${String(err)}`); }
    }
  }

  /** Two callers share one pass: it never runs twice at once. */
  return function run(): Promise<void> {
    running ??= pass().finally(() => { running = null; });
    return running;
  };
}
