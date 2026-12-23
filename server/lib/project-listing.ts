/**
 * TOPIC-LISTED-01: a chat that is the only one of its project is `listed`.
 *
 * The sidebar draws a project chat only while something holds it (a tab, a
 * notification, a pin) or it is `listed`. With no other chat there, closing or
 * never opening its tab takes the whole project out of the sidebar: the chat
 * that had just created it left nothing to click on (23/12).
 */
import type { Database } from "bun:sqlite";
import type { Topic } from "../types";

export interface ProjectListingDeps {
  db: Pick<Database, "query">;
  topicIdsInProject(projectPath: string): string[];
  getTopicById(id: string): Topic | null;
}

/** A board card's session: its card is what shows it, never a sidebar row. */
function isCardSession(db: ProjectListingDeps["db"], topicId: string): boolean {
  try {
    return db.query("SELECT 1 FROM tasks WHERE topic_id = ? OR assigned_topic_id = ? LIMIT 1").get(topicId, topicId) != null;
  } catch {
    return false;
  }
}

/** A chat that can hold its project in the sidebar (not archived, standalone or a card's). */
function canHold(db: ProjectListingDeps["db"], t: Topic): boolean {
  return !t.archived && !t.standalone && !isCardSession(db, t.id);
}

/** The other chats of `topic`'s project that are not moved under another chat by hand. */
function othersInProject(deps: ProjectListingDeps, topic: Topic, projectPath: string): Topic[] {
  return deps.topicIdsInProject(projectPath)
    .filter((id) => id !== topic.id)
    .map((id) => deps.getTopicById(id))
    .filter((other): other is Topic => !!other && !other.adoptedBy && canHold(deps.db, other));
}

/**
 * Mark `topic` listed when its project has no other chat of its own. Call it
 * where a chat enters a project without asking for it (a PATCH, a move, the
 * auto-bind), before saving it. A sub-agent only working in a folder is never
 * marked. True when the mark is new.
 */
export function listIfOnlyProjectChat(deps: ProjectListingDeps, topic: Topic): boolean {
  const { projectPath } = topic;
  if (!projectPath || topic.listed || topic.subagentOf || !canHold(deps.db, topic)) return false;
  if (othersInProject(deps, topic, projectPath).some((other) => !other.subagentOf)) return false;
  topic.listed = true;
  return true;
}

/**
 * The chat asked for this project (`create_project`, `open_project`,
 * `/project`): it stays in the sidebar, whoever the chat's parent is. Marked
 * unless another chat of the project is already listed and so holds it. True
 * when the mark is new.
 */
export function listForProjectGesture(deps: ProjectListingDeps, topic: Topic): boolean {
  const { projectPath } = topic;
  if (!projectPath || topic.listed || !canHold(deps.db, topic)) return false;
  if (othersInProject(deps, topic, projectPath).some((other) => other.listed)) return false;
  topic.listed = true;
  return true;
}
