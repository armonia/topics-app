/**
 * WHY A SUB-AGENT IS NOT MOVING, for the parent that reads `list_agents`.
 *
 * A child held for load looked like one that had stopped, and the parent
 * started it again a few minutes later. This says it is held, why, when it goes
 * on, and that it must be left alone.
 */
import { sharedMachineHeat } from "../services/machine-heat";
import { sharedTurnCeiling } from "../services/turn-ceiling";

const LEAVE_IT = "it resumes by itself, do not stop or restart it";

export function loadWaitOf(sessionKey: string | null | undefined): string | null {
  if (!sessionKey) return null;
  const heat = sharedMachineHeat()?.snapshot();
  const paused = heat?.paused.some((p) => p.sessionKey === sessionKey) ?? false;
  const queued = sharedTurnCeiling()?.queued().includes(sessionKey) ?? false;
  if (!paused && !queued) return null;
  const why = heat && heat.level > 0 ? "the computer is too hot" : "the computer is full";
  const when = heat?.resumeAt ? `, expected around ${new Date(heat.resumeAt).toISOString()}` : "";
  return `${paused ? "its command is paused" : "waiting its turn"} because ${why}${when}; ${LEAVE_IT}`;
}
