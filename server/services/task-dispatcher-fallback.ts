/**
 * task-dispatcher-fallback.ts: a card whose engine has a spent plan moves to
 * the first engine that still has quota instead of waiting days for a person.
 *
 * The rules, in one place:
 * - only a wait longer than `FALLBACK_MIN_WAIT_MS` moves a card: a window that
 *   resets within hours is cheaper to wait for;
 * - the order is the board's, and a free model is never a fallback: they
 *   closed 2 cards out of 10 well, so they stay a manual choice;
 * - when the fallback engine has less than `RESERVE_REMAINING_PCT` of its
 *   weekly quota left, only client cards and urgent cards may take it, so the
 *   last quota stays with the clients;
 * - a card with a session already bound gets a NEW session on the fallback
 *   engine (the model is pinned to a session), with what the old one did
 *   written in the thread, which is the brief the new session reads;
 * - the next ACCOUNT of the same engine is tried before this module acts: the
 *   native provider skips a spent credential source in the same round
 *   (`providers/native/auth.ts`, account failover) and the engine hold that
 *   triggers a move is only set once every account of that engine is spent;
 * - when the original engine is back, cards that have not started return to
 *   their own model.
 */
import type { Task } from "./tasks";
import type { FallbackMove } from "./task-dispatcher-fallback-wiring";
import type { DispatcherCtx } from "./task-dispatcher-context";
import { BOARD_HOLD_KEY, claudeEarlyStop, holdUntilLabel, planUsage, providerHold } from "../lib/provider-hold";
import { isFreeModelId } from "../../shared/free-models";

export const FALLBACK_MIN_WAIT_MS = 6 * 3_600_000;
export const RESERVE_REMAINING_PCT = 30;
/**
 * Urgent on the board's 0-4 scale (0 lowest, 4 urgent). The brief says
 * "priority 1" meaning the top priority in everyday talk; on this board's
 * scale that is 4, and a literal 1 is the second-lowest.
 */
export const RESERVE_PRIORITY = 4;

type Engine = "claude" | "codex" | "jcode";
const DEFAULT_ORDER: readonly Engine[] = ["claude", "codex", "jcode"];
const isEngine = (e: string): e is Engine => e === "claude" || e === "codex" || e === "jcode";
const ENGINE_MODEL: Record<Engine, { model: string; label: string }> = {
  claude: { model: "claude-sonnet-5-5", label: "Claude Sonnet" },
  codex: { model: "codex", label: "Codex" },
  jcode: { model: "jcode", label: "jcode" },
};
const ENGINE_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** What a wait looks like to this module (a subset of `taskPlanWait`'s answer). */
export interface FallbackWait { untilMs?: number; provider: "claude" | "codex"; asksAPerson?: true }

export function createFallback(ctx: DispatcherCtx) {
  const { clock, deps, log } = ctx.core;
  /** Card id -> the model it had before the move, for the way back. */
  const moved = new Map<string, FallbackMove>();
  try { for (const [id, m] of deps.fallbackMoves?.list() ?? []) moved.set(id, m); } catch { /* the way back is lost, the card stays where it is */ }
  const remember = (id: string, m: FallbackMove): void => {
    moved.set(id, m);
    try { deps.fallbackMoves?.set(id, m); } catch { /* memory still holds it */ }
  };
  const forget = (id: string): void => {
    moved.delete(id);
    try { deps.fallbackMoves?.delete(id); } catch { /* a stale row is dropped on the next pass */ }
  };

  /** The board's order, restricted to known engines; the built-in order when unset or empty. */
  function orderFor(task: Task): readonly Engine[] {
    try {
      const own = (deps.fallbackOrder?.(task) ?? []).filter(isEngine);
      if (own.length) return own;
    } catch { /* fall through */ }
    return DEFAULT_ORDER;
  }

  function heldUntil(engine: Engine): number | null {
    if (engine === "codex") return providerHold(clock(), "codex")?.untilMs ?? null;
    if (engine === "claude") {
      const hold = providerHold(clock()) ?? providerHold(clock(), BOARD_HOLD_KEY);
      if (hold) return hold.untilMs;
      return claudeEarlyStop(clock())?.resetsAtMs ?? null;
    }
    // jcode shares the Claude hold key: a billing failure (HTTP 402) on it holds it for an hour.
    return providerHold(clock())?.untilMs ?? null;
  }

  function weeklyRemainingPct(engine: Engine): number | null {
    if (engine !== "claude") return null;
    const week = planUsage(clock())?.sevenDay;
    return week ? Math.max(0, 100 - week.utilization) : null;
  }

  function engineRoutable(engine: Engine): boolean {
    if (engine !== "jcode") return true;
    // jcode is the runtime of the free models: unless the wiring says its model is paid, it is a free one, never an automatic fallback.
    if (deps.engineModelIsFree?.(ENGINE_MODEL.jcode.model) ?? true) return false;
    try { deps.resolveTaskProvider?.(ENGINE_MODEL.jcode.model, false); return !!deps.resolveTaskProvider; }
    catch { return false; }
  }

  const isClientCard = (task: Task): boolean => {
    try { return deps.isClientCard?.(task) ?? false; } catch { return false; }
  };

  function note(task: Task, content: string, slot?: string): void {
    try { deps.svc.addComment({ taskId: task.id, author: "system", content, kind: "service", replaces: slot, once: slot ? true : undefined }); }
    catch { /* the card may have moved */ }
  }

  /** The previous session's work, as the brief the new session reads. */
  function previousWork(task: Task): string {
    try {
      const last = deps.attempts?.list(task.id).at(-1);
      if (!last) return "";
      const bits = [
        last.branch ? `ramo \`${last.branch}\`` : null,
        last.commit ? `ultimo commit \`${last.commit.slice(0, 10)}\`` : null,
        last.summary ? `ultimo messaggio: ${last.summary.slice(0, 280)}` : null,
      ].filter(Boolean);
      return bits.length ? ` La sessione precedente aveva fatto: ${bits.join("; ")}.` : "";
    } catch { return ""; }
  }

  /**
   * The card's engine has a wall. Returns "moved" when the model was switched
   * (a bound session is released, so the card starts a new one), "reserved"
   * when it stays and the thread says when, or null when nothing applies.
   */
  function onWall(task: Task, wait: FallbackWait): "moved" | "reserved" | null {
    if (wait.untilMs === undefined || wait.untilMs - clock() <= FALLBACK_MIN_WAIT_MS) return null;
    if (isFreeModelId(task.model ?? "")) return null;
    const label = ENGINE_LABEL[wait.provider] ?? wait.provider;
    const until = holdUntilLabel({ untilMs: wait.untilMs }, clock());
    let reservedWake: number | null = null;
    for (const engine of orderFor(task)) {
      if (engine === wait.provider || !engineRoutable(engine)) continue;
      if (heldUntil(engine) !== null) continue;
      const remaining = weeklyRemainingPct(engine);
      if (remaining !== null && remaining < RESERVE_REMAINING_PCT
        && !isClientCard(task) && task.priority < RESERVE_PRIORITY) {
        reservedWake = planUsage(clock())?.sevenDay?.resetsAtMs ?? wait.untilMs;
        continue;
      }
      const target = ENGINE_MODEL[engine];
      const original = task.model ?? null;
      const session = !!task.assignedTopicId;
      try {
        if (session) ctx.queue.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true, reason: `${label} esaurito fino al ${until}: nuova sessione su ${target.label}` });
        const updated = deps.svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { model: target.model } });
        ctx.queue.emit(updated);
        task.model = target.model;
        task.assignedTopicId = null;
      } catch (err) { log(`fallback of task ${task.id} to ${engine} failed`, err); return null; }
      if (!moved.has(task.id)) remember(task.id, { from: original, engine: wait.provider, to: target.model });
      note(task, `${label} esaurito fino al ${until}: passo a ${target.label}.${session ? " Nuova sessione." + previousWork(task) : ""}`);
      return "moved";
    }
    if (reservedWake !== null) {
      const at = holdUntilLabel({ untilMs: reservedWake }, clock());
      note(task, `${label} esaurito fino al ${until}. Il motore di ripiego ha meno del ${RESERVE_REMAINING_PCT}% di quota settimanale: resta ai clienti e alle card urgenti. Questa card riparte dopo il ${at}.`, "Fallback:");
      return "reserved";
    }
    return null;
  }

  /** Cards that moved and whose engine is back, still not started: back to their model. */
  function giveBack(todos: Task[]): void {
    for (const task of todos) {
      const entry = moved.get(task.id);
      if (!entry) continue;
      if (task.model !== entry.to) { forget(task.id); continue; }
      if (heldUntil(entry.engine) !== null) continue;
      try {
        ctx.queue.emit(deps.svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { model: entry.from ?? "" } }));
        task.model = entry.from;
        forget(task.id);
        note(task, `${ENGINE_LABEL[entry.engine]} è di nuovo disponibile: la card torna al suo modello.`);
      } catch { /* retried next tick */ }
    }
  }

  return { onWall, giveBack };
}
