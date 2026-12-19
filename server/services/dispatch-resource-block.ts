import { dispatchResourceVerdict, type MemoryFloorHold, type ResourceFloorVerdict } from "./dispatch-capacity";
import type { MacMemoryPressureVerdict } from "./mac-memory-pressure-gate";
import type { HeldMemory } from "./mem-signal";
import type { MemoryFamily } from "./memory-owners";

export interface DispatchResourceBlockDeps {
  worktreesPath(): string;
  heldMemory(): HeldMemory;
  isCliRuntime(): boolean;
  readFreeGB?(path: string): number | null;
  memoryOwners?(): readonly MemoryFamily[];
  /** The macOS pressure gate on the latest sample (`mac-memory-pressure-gate.ts`); `null` = open. */
  memoryPressure?(): MacMemoryPressureVerdict | null;
}

export function createDispatchResourceBlock(
  deps: DispatchResourceBlockDeps,
): (hold: MemoryFloorHold) => ResourceFloorVerdict {
  return (hold) => {
    const verdict = dispatchResourceVerdict(
      deps.worktreesPath(),
      deps.readFreeGB,
      deps.heldMemory,
      deps.isCliRuntime(),
      hold,
      deps.memoryOwners?.() ?? [],
    );
    // A full disk speaks first, as it does over the memory floor: it breaks, RAM degrades.
    if (verdict.kind === "disk") return verdict;
    // THE PRESSURE GATE HAS NO FIRST-CARD EXEMPTION. The memory floor waives one
    // card when none of our work is on the machine; here the kernel itself says
    // the machine is short, and one more card is what froze Beeper and Discord
    // on 18/12/2026 while the floor read room that compression had already spent.
    const pressure = (() => { try { return deps.memoryPressure?.() ?? null; } catch { return null; } })();
    if (pressure) {
      return {
        reason: pressure.reason,
        kind: "memory_pressure",
        memoryFirstCardExempt: false,
        memoryPressure: pressure.cause,
        ...(verdict.startGB != null ? { startGB: verdict.startGB } : {}),
      };
    }
    return verdict;
  };
}
