/**
 * The server-wide state a detached native turn changes from its own process.
 *
 * A turn in the turn host (the Rust binary, `native/turn-host`) changes state
 * the server keeps in module memory: the provider hold and the plan usage
 * (`lib/provider-hold.ts`), and the commands it runs
 * (`lib/native-command-registry.ts`). Without the server's copy the dispatcher
 * kept starting cards into a spent plan window, and the swap freezer could not
 * see a single native command. So the host journals each change and the
 * server applies it here.
 *
 * Replays are the catch: after a restart the whole journal is read again, and
 * an old reading must not overwrite a newer one. Every event carries its time
 * and is applied only if nothing newer is already there.
 */

import type { SteerItem } from "../../lib/turn-steer";
import {
  clearProviderHold,
  lastApiAnswerMs,
  liftApiDownHold,
  planUsage,
  providerHold,
  recordPlanUsage,
  setProviderHold,
  type UsageWindowKind,
} from "../../lib/provider-hold";
import { registerNativeCommand } from "../../lib/native-command-registry";
import type { PlanUsage } from "../../../shared/provider-hold";
import { freezeWhy } from "../../../shared/freeze-cause";
import type { JournalEvent } from "./turn-journal";
import { recordEndedJob } from "../../../scripts/lib/bridge/server-jobs";
import { recordProcesses } from "../../lib/chat-processes";

/** A control line the server sends to the host on stdin. */
export type HostControl =
  | { t: "abort"; cause: string }
  | { t: "freeze"; pid: number }
  | { t: "thaw"; pid: number; frozenMs: number; why: string }
  /** A message the person wrote meanwhile, for the next round (`lib/turn-steer.ts`). */
  | { t: "steer"; item: SteerItem & { prompt?: string } };

/**
 * Server side: applies a turn's journaled effects. `control` reaches the host
 * (freeze and thaw of a command's own deadline). `close` forgets the commands
 * still registered: the host is gone, and its pids may be reused.
 */
export function applyTurnEffects(sessionKey: string, control: (msg: HostControl) => void, hostPid: () => number | null = () => null): {
  apply: (ev: JournalEvent) => void;
  close: () => void;
} {
  const commands = new Map<number, () => void>();
  const startedAt = new Map<number, number>();
  const apply = (ev: JournalEvent): void => {
    switch (ev.e) {
      case "hold": {
        const now = Date.now();
        const active = providerHold(now);
        if (ev.hold) {
          // Dated at the event, not at the reading: a replayed [set, lift]
          // must end lifted, and the lift is checked against `sinceMs`.
          if (ev.hold.untilMs > now) setProviderHold({ untilMs: ev.hold.untilMs, window: ev.hold.window as UsageWindowKind, reason: ev.hold.reason }, Math.min(ev.at, now));
        } else if (active && ev.lifted && active.window === ev.lifted.window && active.sinceMs <= ev.at) {
          clearProviderHold();
        }
        return;
      }
      case "plan_usage": {
        const seen = planUsage();
        if (seen && seen.observedAtMs > ev.at) return;
        recordPlanUsage(ev.u as Omit<PlanUsage, "observedAtMs">, ev.at);
        return;
      }
      case "api_ok": {
        // An outage hold set after this answer is about a later failure.
        const active = providerHold();
        if (active?.window === "api-down" && active.sinceMs > ev.at) return;
        // A replayed answer older than the last one seen would move the
        // outage clock back (`ripresa-boot` reads it).
        if (ev.at <= lastApiAnswerMs()) return;
        liftApiDownHold(ev.at);
        return;
      }
      case "cmd_start": {
        commands.get(ev.pid)?.();
        startedAt.set(ev.pid, ev.at);
        commands.set(ev.pid, registerNativeCommand({
          sessionKey,
          pid: ev.pid,
          command: ev.command,
          startedAt: ev.at,
          onFreeze: () => control({ t: "freeze", pid: ev.pid }),
          onThaw: (frozenMs, cause) => control({ t: "thaw", pid: ev.pid, frozenMs, why: freezeWhy(cause) }),
        }));
        return;
      }
      case "procs_started":
        recordProcesses(sessionKey, ev.list);
        break;
      case "cmd_end": {
        commands.get(ev.pid)?.();
        commands.delete(ev.pid);
        // The host reaped it: its CPU is now in the host's children counter (`lib/server-jobs.ts`).
        const reaper = hostPid();
        const commandStart = startedAt.get(ev.pid);
        startedAt.delete(ev.pid);
        if (reaper !== null && commandStart !== undefined) {
          recordEndedJob({ pid: ev.pid, owner: { kind: "chat", sessionKey }, reaper, cpuSeconds: null, startedAt: commandStart, at: Date.now() });
        }
        return;
      }
      default:
        return;
    }
  };
  return {
    apply,
    close: () => {
      for (const forget of commands.values()) forget();
      commands.clear();
    },
  };
}
