/**
 * The scheduled jobs and the chat channels that sit under no project yet, each
 * with the project its own name or folder says, and the writes a person's yes,
 * no or undo makes. Reading never links anything.
 *
 * A one-time job is a card to come, not an automation, and a card job already
 * has its board: neither is listed. Private chats stay out as well.
 */
import { openChannelsDb } from "./channels-db";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { projectIdForPath } from "../../shared/board-base";
import { commandPaths, suggestProject, type ProjectSuggestion } from "../../shared/project-suggest";
import type { ProjectLinkRef, ProjectLinkSubject } from "../../shared/project-links";
import type { Project } from "../types";
import { JobsError, type createJobsService, type ScheduledJobView } from "../schedule/jobs-service";
import type { ProjectStore } from "./project-store";

export interface GroupChat { chat: string; title: string; service: string }

/** The group chats the channel service answers in, by their own last title (never a thread's). No database: none. */
export function readGroupChats(path: string): GroupChat[] {
  if (!existsSync(path)) return [];
  const db = openChannelsDb(path);
  try {
    return (db.query(
      `SELECT chat, channel, json_extract(meta, '$.chat_title') AS title FROM turns WHERE id IN (
         SELECT max(id) FROM turns WHERE chat_type = 'group' AND (thread IS NULL OR thread = '') AND json_extract(meta, '$.chat_title') <> '' GROUP BY chat)
       ORDER BY title`,
    ).all() as Array<{ chat: string; channel: string | null; title: string }>)
      // «discord:second» is the second account of the same service.
      .map((row) => ({ chat: row.chat, title: row.title, service: (row.channel ?? "").split(":")[0]! }));
  } catch (error) {
    console.warn("[project-links] channel service not readable:", error);
    return [];
  } finally {
    db.close();
  }
}

interface Deps {
  db: Database;
  store: ProjectStore;
  jobs: ReturnType<typeof createJobsService>;
  groupChats(): GroupChat[];
  /** The agents and the people here: their names say who, not where. */
  whoNames(): string[];
}

const isPlaceable = (job: ScheduledJobView) => !job.projectId && !job.shadow && job.schedule.kind !== "at" && job.action.kind !== "card";

export function createProjectLinks({ db, store, jobs, groupChats, whoNames }: Deps) {
  const refusedPairs = () => new Set((db.query("SELECT kind, subject_id, project_id FROM project_link_refusals").all() as Array<{ kind: string; subject_id: string; project_id: string }>)
    .map((row) => `${row.kind} ${row.subject_id} ${row.project_id}`));

  function list(projects: Project[]): ProjectLinkSubject[] {
    const who = whoNames();
    const refused = refusedPairs();
    const propose = (kind: ProjectLinkRef["kind"], id: string, name: string, paths: string[]): ProjectSuggestion | null => {
      const found = suggestProject({ name, paths }, projects, who);
      return found && !refused.has(`${kind} ${id} ${found.projectId}`) ? found : null;
    };
    const linked = new Set(store.list().flatMap((project) => project.channelChats ?? []));
    return [
      ...jobs.list().filter(isPlaceable).map((job): ProjectLinkSubject => ({
        kind: "job", id: job.id, name: job.name, service: null, enabled: job.enabled,
        // An agent's chat with no agent of its own runs in the project's folder: the person is told before saying yes.
        movesRun: job.action.kind === "agent" && !job.action.agentId,
        suggestion: propose("job", job.id, job.name, job.action.kind === "command" ? commandPaths(job.action.argv, job.action.cwd) : []),
      })),
      ...groupChats().filter((chat) => !linked.has(chat.chat)).map((chat): ProjectLinkSubject => ({
        kind: "channel", id: chat.chat, name: chat.title, service: chat.service, enabled: true, movesRun: false,
        suggestion: propose("channel", chat.chat, chat.title, []),
      })),
    ];
  }

  const liveJob = (id: string): ScheduledJobView | null => {
    try { return jobs.get(id); } catch (error) { if (error instanceof JobsError) return null; throw error; }
  };

  /** False when there is nothing to link any more: the subject is gone or somebody placed it meanwhile. */
  function link(ref: ProjectLinkRef, project: Project): boolean {
    if (ref.kind === "job") {
      const job = liveJob(ref.id);
      if (!job || !isPlaceable(job)) return false;
      jobs.update(ref.id, { projectId: projectIdForPath(project.path) });
      return true;
    }
    const chats = store.get(project.id)?.channelChats ?? [];
    if (!groupChats().some((chat) => chat.chat === ref.id) || chats.includes(ref.id)) return false;
    store.update(project.id, { channelChats: [...chats, ref.id] });
    return true;
  }

  function refuse(ref: ProjectLinkRef): void {
    db.run("INSERT OR IGNORE INTO project_link_refusals (kind, subject_id, project_id, created_at) VALUES (?, ?, ?, ?)", [ref.kind, ref.id, ref.projectId, new Date().toISOString()]);
  }

  function reconsider(ref: ProjectLinkRef): void {
    db.run("DELETE FROM project_link_refusals WHERE kind = ? AND subject_id = ? AND project_id = ?", [ref.kind, ref.id, ref.projectId]);
  }

  /** Takes back a yes. A job moved elsewhere since then stays where it is, and an earlier no on the same pair stays a no. */
  function undo(ref: ProjectLinkRef, project: Project): void {
    if (ref.kind === "job") {
      if (liveJob(ref.id)?.projectId === projectIdForPath(project.path)) jobs.update(ref.id, { projectId: null });
      return;
    }
    const chats = store.get(project.id)?.channelChats ?? [];
    if (chats.includes(ref.id)) store.update(project.id, { channelChats: chats.filter((chat) => chat !== ref.id) });
  }

  return { list, link, refuse, reconsider, undo };
}
