/** `attention-sync.ts` on the real attention store: what waits for the person lights the job's own subject. */
import type { Database } from "bun:sqlite";
import { closeHold, openHold, turnEnded } from "../attention/store";
import { jobSubject } from "../../shared/attention";
import { syncAutomationAttention, type AutomationBell } from "./attention-sync";

const bell: AutomationBell = {
  waits: (jobId, waitId, words) => { openHold(jobSubject(jobId), "automation", { kind: "permission", id: waitId, text: words }); },
  clear: (jobId) => { closeHold(jobSubject(jobId), "automation"); },
  failed: (jobId, turnId, words) => { turnEnded(jobSubject(jobId), { turnId, outcome: "error", detail: words }); },
};

/** The sync as the server runs it: a fault is logged and never reaches the tick or the write that asked. */
export function createAutomationBellSync(db: Database, now: () => Date): () => void {
  return () => {
    try { syncAutomationAttention(db, bell, now()); } catch (error) { console.warn("[schedule] bell sync failed:", error); }
  };
}
