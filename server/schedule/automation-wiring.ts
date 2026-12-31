/**
 * What the server boot hangs on the engine for automations: the workflow
 * executor, the sync of the bell (`attention-sync.ts` on the real attention
 * store) and the notices of the jobs that wait for the person.
 */
import type { Database } from "bun:sqlite";
import { recordSubjectNotice } from "../attention/owner-notices";
import { closeHold, getAttention, markAttentionSeen, openHold, turnEnded } from "../attention/store";
import { jobSubject } from "../../shared/attention";
import { SWITCH_ON, syncAutomationAttention, type AutomationBell } from "./attention-sync";
import { createWorkflowAction, type WorkflowOptions } from "./workflow";

const bell: AutomationBell = {
  waits: (jobId, waitId, words) => { openHold(jobSubject(jobId), "automation", { kind: waitId === SWITCH_ON ? "parked" : "permission", id: waitId, text: words }); },
  clear: (jobId) => { closeHold(jobSubject(jobId), "automation"); },
  recovered: (jobId) => {
    const at = getAttention(jobSubject(jobId));
    if (at.lit && at.outcome === "error") markAttentionSeen([{ subject: at.subject, epoch: at.epoch, turnAt: at.lastTurnAt }]);
  },
  failed: (jobId, turnId, words) => { turnEnded(jobSubject(jobId), { turnId, outcome: "error", detail: words }); },
};

/** A job made without the person's signature waits in pause (R26): a row under its own subject, which lights nothing by itself. */
const notices = {
  onPausedByAgent: (job: { id: string; name: string }) => recordSubjectNotice({ subject: jobSubject(job.id), title: `The job "${job.name}" waits for you`, body: "It was created without your signature. It is paused until you turn it on.", dedupeKey: `agent-job:${job.id}`, lights: false }),
  onAgentLimit: (limit: number) => recordSubjectNotice({ subject: jobSubject("agent-jobs-limit"), title: `${limit} jobs started by agents are on: the limit`, body: "The next one an agent creates or switches on waits for you. Switch off the ones you do not need.", dedupeKey: `agent-jobs-limit:${new Date().toISOString().slice(0, 10)}`, lights: false }),
};

export function wireAutomations(db: Database, options: WorkflowOptions & { now: () => Date }) {
  return {
    workflow: createWorkflowAction(db, options),
    notices,
    /** A fault is logged and never reaches the tick or the write that asked. */
    syncBell(): void {
      try { syncAutomationAttention(db, bell, options.now()); } catch (error) { console.warn("[schedule] bell sync failed:", error); }
    },
  };
}
