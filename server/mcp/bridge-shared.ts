/** Response shapes and helpers shared by more than one family of bridge tools. */

/**
 * Response shapes returned by the topics-app HTTP surface for the Phase-1
 * bridge tools. These live at a trust boundary (a remote process with no tsc
 * gate), so callers declare the field they read rather than passing `any`
 * around. Fields stay optional — the parsed body is still untrusted input and
 * each caller guards what it actually uses.
 */
export interface RunScriptResp { processId?: string; pid?: number }
import type { OwedAnswer } from "../../shared/open-questions";
import type { PortInUse } from "../lib/occupied-ports";
export interface ScriptRow {
  status?: string;
  scriptName?: string;
  processId?: string;
  pid?: number;
  ports?: number[];
  exitCode?: number | null;
  timedOut?: boolean;
}
export interface ScriptsResp { scripts?: ScriptRow[]; portsInUse?: PortInUse[] }
export interface ProcessOutputResp {
  output?: string;
  offset?: number;
  status?: string;
  done?: boolean;
  exitCode?: number | null;
  /** Set when the time cap stopped the command: the cap in minutes. */
  capStopMinutes?: number;
}
export interface ProcessWaitResp extends ProcessOutputResp {
  reason?: string;
  waitedMs?: number;
  truncatedLines?: number;
  scriptName?: string;
}
export interface TaskRow {
  status?: string;
  text?: string;
  id?: string;
  projectId?: string;
  project_id?: string;
  priority?: number;
  assignedTo?: string;
  assigned_to?: string;
  parentTaskId?: string | null;
  parent_task_id?: string | null;
  /** The acceptance bar of the card, absent when nobody wrote one. */
  bar?: string;
  archived?: boolean;
  /** The answers given on the card that its agent has not received yet. */
  owedAnswers?: OwedAnswer[];
}
export interface TasksResp { tasks?: TaskRow[] }
/**
 * `pending` = i check pre-review stanno ancora girando (202). Non e' un esito:
 * il task non si e' mosso, e sta a noi rimetterci in fila con un'altra gamba.
 */
export interface UpdateTaskResp { status?: string; id?: string; text?: string; pending?: boolean; wakes?: boolean }
export interface CommentRow { id?: string; author?: string; content?: string; kind?: string; origin?: string | null; createdAt?: string }
export interface GetTaskResp { task?: TaskRow; comments?: CommentRow[] }
export interface CreateTaskResp { id?: string; status?: string; deduped?: boolean }
export interface CommentResp { id?: string; taskTitle?: string }

/** Pause between poll legs; shared by the board and human-prompt tools. */
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
