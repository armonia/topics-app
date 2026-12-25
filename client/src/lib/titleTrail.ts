import type { Topic } from '../types';
import { projectRootOf } from '../state/projectRoots';

/**
 * THE LEVELS ABOVE A TITLE, read from the data the column nests by: a chat sits
 * under the chat that spawned it (`subagentOf`) or the one it was moved under
 * (`adoptedBy`), and a chat with neither sits in its project's folder.
 */
type TrailTopic = Pick<Topic, 'id' | 'name' | 'sessionKey' | 'subagentOf' | 'adoptedBy' | 'projectPath' | 'archived' | 'updatedAt'>;
type TrailTopics = Readonly<Record<string, TrailTopic | undefined>>;

const parentKey = (t: TrailTopic) => {
  const key = t.subagentOf ?? t.adoptedBy;
  return key && key !== t.sessionKey ? key : null;
};

/** A chat in a worktree sits on the level of its project. */
const rootOf = (t: TrailTopic) => (t.projectPath ? projectRootOf(t.projectPath) : null);

/** The chats above this one, the outermost first. Empty for a chat of its own. */
export function chatAncestors(topics: TrailTopics, topicId: string | undefined): TrailTopic[] {
  const start = topicId ? topics[topicId] : undefined;
  if (!start || !parentKey(start)) return [];
  const byKey = new Map<string, TrailTopic>();
  for (const t of Object.values(topics)) if (t) byKey.set(t.sessionKey, t);
  const out: TrailTopic[] = [];
  const seen = new Set([start.id]);
  for (let at = byKey.get(parentKey(start)!); at && !seen.has(at.id);) {
    seen.add(at.id);
    out.unshift(at);
    const above = parentKey(at);
    at = above ? byKey.get(above) : undefined;
  }
  return out;
}

/**
 * The chats on the same level as this one, itself included, latest first:
 * those under the same chat, or the project's own. A chat outside a project
 * has no level to list, the column is that list.
 */
export function chatSiblings(topics: TrailTopics, topicId: string): TrailTopic[] {
  const self = topics[topicId];
  if (!self) return [];
  const above = parentKey(self);
  if (!above && !self.projectPath) return [self];
  return Object.values(topics)
    .filter((t): t is TrailTopic => !!t && (t.id === topicId || (!t.archived
      && parentKey(t) === above && (above !== null || rootOf(t) === rootOf(self)))))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}
