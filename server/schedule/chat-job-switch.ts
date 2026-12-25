/** The jobs a chat answer may switch on, read and written through the jobs service (SCHED-16). */
import type { AskableJobView } from "../../shared/types";
import type { ChatJobs } from "../lib/chat-job-enable";
import { firstOccurrence } from "../../shared/schedule";
import { JobsError, type createJobsService } from "./jobs-service";

/** What the panel shows of a command or a prompt. A cut one says so, or the person agrees to less than it runs. */
const MAX_RUNS_SHOWN = 200;

export function createChatJobSwitch(jobs: ReturnType<typeof createJobsService>): ChatJobs {
  const look = (id: string, askedAt: number | undefined): AskableJobView => {
    let job;
    try { job = jobs.get(id); } catch (error) {
      if (error instanceof JobsError && error.status === 404) return { jobId: id, verdict: "not_found" };
      throw error;
    }
    // Every write of a job stamps `updatedAt`. With no time for the question there is nothing to compare: closed.
    const verdict = askedAt === undefined || Date.parse(job.updatedAt) > askedAt ? "changed" : job.enabled ? "already_on" : "switchable";
    let next: string | null = null;
    try { next = firstOccurrence(job.schedule, new Date())?.toISOString() ?? null; } catch { /* a schedule with no instant left */ }
    const action = job.action as { kind: string; argv?: string[]; prompt?: string; text?: string };
    const runs = action.argv?.join(" ") ?? action.prompt ?? action.text ?? action.kind;
    return { jobId: id, verdict, name: job.name, schedule: job.schedule, next, deliver: job.deliver, runs: runs.length > MAX_RUNS_SHOWN ? `${runs.slice(0, MAX_RUNS_SHOWN)}…` : runs };
  };
  return {
    look: (ids, askedAt) => ids.map((id) => look(id, askedAt)),
    switchOn: (ids, askedAt, author) => ids.map((jobId) => {
      const { verdict, name } = look(jobId, askedAt);
      if (verdict !== "switchable") return { jobId, name, outcome: verdict };
      try {
        jobs.update(jobId, { enabled: true }, { signed: true, author });
        return { jobId, name, outcome: "switched_on" as const };
      } catch (error) {
        if (!(error instanceof JobsError)) throw error;
        return { jobId, name, outcome: "refused" as const, reason: error.message };
      }
    }),
  };
}
