/**
 * WHERE THE STORE READS ITS RE-READ INPUTS AT EVERY START (notifications-
 * redesign, design section 7): the `AttentionBootReader` the server hands to
 * `recomposeAttentionOnBoot`, from the database and the live registries.
 *
 * Out of `server.ts` so the readings that decide whether a restart is a death
 * are tested against a real database: a chat waiting on its own `run_command`
 * is not dead because its CLI is (review 2, B3), and a plan panel still on its
 * row is a wait that survived the restart (review 2, B4).
 */
import type { Database } from "bun:sqlite";
import { terminalIdOfSubject, topicIdOfSubject } from "../../shared/attention";
import { recentActiveRows, type ActiveRowsSource } from "../lib/ask-answer-routing";
import { toolCallWaitingOnRows } from "../lib/question-outlives-asker";
import type { AttentionBootReader } from "./store";
import { createTaskService, type Task } from "../services/tasks";
import { cardWaitsOnPerson } from "../../shared/review-place-field";

export interface AttentionBootSources extends ActiveRowsSource {
  db: Database & ActiveRowsSource["db"];
  getTopicById: (id: string) => { sessionKey?: string | null; archived?: boolean } | null | undefined;
  /** The CLI of this session still holds work or a wake (`sessionHasBackgroundWork`). */
  cliHasWork: (sessionKey: string) => boolean;
  /** A Topics `run_command` of this session still owes it a wake (`commandWakeState` not `none`). */
  commandOwesWake: (sessionKey: string) => boolean;
  /** A `spawn_agent` child of this session still runs or owes it a result (`subagentWakeState` not `none`). */
  subagentOwesWake?: (sessionKey: string) => boolean;
  /** The chat subjects of the board agents in flight (dispatcher). */
  dispatchedSubjects: () => string[];
  decode: (value: unknown) => string | null | undefined;
}

export function attentionBootReader(src: AttentionBootSources): AttentionBootReader {
  const sessionOf = (subject: string): string | null => {
    const topicId = topicIdOfSubject(subject);
    return topicId ? src.getTopicById(topicId)?.sessionKey ?? null : null;
  };
  return {
    liveProcess: (subject) => {
      if (topicIdOfSubject(subject)) {
        const sk = sessionOf(subject);
        return !!sk && src.cliHasWork(sk);
      }
      const terminalId = terminalIdOfSubject(subject);
      if (terminalId) {
        const row = src.db.query("SELECT status FROM terminal_sessions WHERE id = ?").get(terminalId) as { status?: string } | null;
        return !!row && row.status !== "dormant";
      }
      return true;
    },
    commandOwed: (subject) => {
      const sk = sessionOf(subject);
      return !!sk && src.commandOwesWake(sk);
    },
    subagentOwed: (subject) => {
      const sk = sessionOf(subject);
      return !!sk && src.subagentOwesWake?.(sk) === true;
    },
    planWaiting: (subject, toolCallId) => {
      const sk = sessionOf(subject);
      if (!sk) return false;
      try { return toolCallWaitingOnRows(recentActiveRows(src, sk), toolCallId, src.decode); } catch { return false; }
    },
    // WHO WAITS FOR A PERSON IS NOT DECIDED HERE: the same `cardWaitsOnPerson` the live card-sync reads
    // (shared/review-place-field.ts), so a restart does not relight a `failed`/`blocked` park or a review
    // a scheduled reviewer still holds. The SQL only narrows the candidates.
    // Every card, steps included: a step's project and title ride on its row,
    // because the board feed holds roots only and cannot place it.
    cards: () => {
      const service = createTaskService(src.db);
      const rows = src.db.query(
        `SELECT id, project_id, text, status, dispatch_error, review_at, updated_at FROM tasks
          WHERE archived = 0 AND (status = 'review' OR (status = 'backlog' AND dispatch_state IN ('failed', 'blocked', 'waited_out'))
             OR (status != 'done' AND id IN (SELECT task_id FROM open_questions WHERE status = 'open')))`,
      ).all() as Array<{ id: string; project_id: string | null; text: string | null; status: string; dispatch_error: string | null; review_at: string | null; updated_at: string }>;
      const out: NonNullable<ReturnType<NonNullable<AttentionBootReader["cards"]>>> = [];
      for (const r of rows) {
        let task: Task | undefined;
        try { task = service.get(r.id)?.task; } catch { continue; }
        if (!task || !cardWaitsOnPerson(task)) continue;
        if (r.status === "review") out.push({ taskId: r.id, status: "review", since: r.review_at ?? r.updated_at, projectId: r.project_id ?? null, title: r.text ?? null });
        else if (task.openQuestions?.length) out.push({ taskId: r.id, status: "question", since: task.openQuestions[0]!.createdAt, detail: task.openQuestions[0]!.question, projectId: r.project_id ?? null, title: r.text ?? null });
        else if (task.waitOnPerson?.reason === "parked") out.push({ taskId: r.id, status: "parked", since: r.updated_at, detail: r.dispatch_error, projectId: r.project_id ?? null, title: r.text ?? null });
      }
      return out;
    },
    archived: (subjects) => new Set(subjects.filter((subject) => {
      const topicId = topicIdOfSubject(subject);
      if (!topicId) return false;
      const topic = src.getTopicById(topicId);
      return !topic || !!topic.archived;
    })),
    closed: (subjects) => new Set(subjects.filter((subject) => {
      const terminalId = terminalIdOfSubject(subject);
      if (!terminalId) return false;
      return !src.db.query("SELECT 1 FROM terminal_sessions WHERE id = ?").get(terminalId);
    })),
    dispatched: src.dispatchedSubjects,
  };
}
