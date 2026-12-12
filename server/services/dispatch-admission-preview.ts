import { capMode, type AdmissionVerdict, type DispatchAdmission, type GlobalDispatchCap } from "../../shared/board";
import type { ResourceFloorVerdict } from "./dispatch-capacity";

export function buildDispatchAdmissionPreview(deps: {
  drainBlock(): string | null;
  frozenCount(): number;
  floorVerdict(): ResourceFloorVerdict | null;
  globalCap(): GlobalDispatchCap;
  budgetVerdict(cap: GlobalDispatchCap): {
    verdict: AdmissionVerdict;
    mem: { ourMemGB: number; usableMemGB: number };
  } | null;
  /** True when the asked board's project is paused at its quota limit. */
  projectPaused?(): boolean;
  memoryClause(
    verdict: Pick<AdmissionVerdict, "blockedBy" | "costMemGB" | "freeQuotaMemGB">,
    mem: { ourMemGB: number; usableMemGB: number },
  ): "quota" | "footprint" | null;
}): DispatchAdmission | null {
  try {
    const held = (blockedBy: "floor" | "drain" | "projectPause", reason: string): DispatchAdmission =>
      ({ admit: false, blockedBy, firstAgentExempt: false, costCoreUnits: 0, reason });
    // The project's own pause comes first: it is the cause for that board's cards,
    // and a machine-wide line behind it would hide it.
    if (deps.projectPaused?.()) return held("projectPause", "ferma: progetto in pausa per quota"); // allow-italian: reason shown to the person
    const drain = deps.drainBlock();
    if (drain) return held("drain", drain);
    const floor = (() => { try { return deps.floorVerdict(); } catch { return null; } })();
    if (floor?.reason) return held("floor", floor.reason);
    const exempt = floor?.memoryFirstCardExempt ?? false;
    const exemptPass: DispatchAdmission | null = exempt
      ? { admit: true, blockedBy: null, firstAgentExempt: true, costCoreUnits: 0 }
      : null;
    const cap = deps.globalCap();
    if (capMode(cap) !== "resources") return exemptPass;
    const computed = deps.budgetVerdict(cap);
    if (!computed) return exemptPass;
    const { verdict, mem } = computed;
    // Same rule as the tick: the room a freeze made is the frozen checks', so
    // the panel must not say "would start" while the queue is held for them.
    const frozen = verdict.admit && deps.frozenCount() > 0;
    return {
      admit: verdict.admit && !frozen,
      blockedBy: frozen ? "frozen" : verdict.blockedBy,
      ...(frozen ? { reason: "prima ripartono i check congelati" } : {}),
      firstAgentExempt: !frozen && (verdict.firstAgentExempt || exempt),
      costCoreUnits: verdict.costCoreUnits,
      usedCoreUnits: verdict.usedCoreUnits,
      usableCoreUnits: verdict.usableCoreUnits,
      pendingAdmissions: verdict.pendingAdmissions,
      costMemGB: verdict.costMemGB,
      freeQuotaMemGB: verdict.freeQuotaMemGB,
      ourMemGB: mem.ourMemGB,
      usableMemGB: mem.usableMemGB,
      memClause: deps.memoryClause(verdict, mem),
    };
  } catch { return null; }
}
