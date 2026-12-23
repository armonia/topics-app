/**
 * TOPIC-LISTED-01: a chat entering a project with no listed chat is `listed`.
 *
 * The sidebar draws a project chat only while something holds it (a tab, a
 * notification, a pin) or it is `listed`. With no listed chat there, closing or
 * never opening its tab takes the whole project out of the sidebar: the chat
 * that had just created it left nothing to click on (23/12). An unlisted chat
 * already there does not hold the row, so it does not count.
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

/** Does this chat get its own row under the project (not nested, not a card's)? */
function isProjectChat(db: ProjectListingDeps["db"], t: Topic): boolean {
  return !t.archived && !t.standalone && !t.subagentOf && !isCardSession(db, t.id);
}

/**
 * Mark `topic` listed when its project has no other listed chat of its own. Call it
 * where a chat enters a project, before saving it. True when the mark is new.
 */
export function listIfOnlyProjectChat(deps: ProjectListingDeps, topic: Topic): boolean {
  const { projectPath } = topic;
  if (!projectPath || topic.listed || !isProjectChat(deps.db, topic)) return false;
  const shared = deps.topicIdsInProject(projectPath).some((id) => {
    if (id === topic.id) return false;
    const other = deps.getTopicById(id);
    return !!other?.listed && !other.adoptedBy && isProjectChat(deps.db, other);
  });
  if (shared) return false;
  topic.listed = true;
  return true;
}
