/**
 * The comments of a version (project + title): the conversation on the milestone
 * card. They wake nobody: a comment here is a note people and agents read.
 */
import type { Database } from "bun:sqlite";
import type { PlanComment } from "../../shared/plan";
import { allowedMedia } from "../lib/allowed-media";
import { PlanError, titleKey, versionExists } from "./plan";

const MAX_MEDIA = 8;

interface CommentRow {
  id: string; project_id: string; author: string; content: string; media: string | null; created_at: string;
}

const shown = (r: CommentRow): PlanComment => ({
  id: r.id, projectId: r.project_id, author: r.author, content: r.content,
  media: r.media ? (JSON.parse(r.media) as string[]) : [], createdAt: r.created_at,
});

function versionOf(db: Database, projectId: unknown, title: unknown): { projectId: string; key: string; title: string } {
  if (typeof projectId !== "string" || !projectId || typeof title !== "string" || !title.trim()) {
    throw new PlanError("invalid_input", "projectId and title are required");
  }
  if (!versionExists(db, projectId, title)) throw new PlanError("not_found", "version not found");
  return { projectId, key: titleKey(title), title: title.trim() };
}

export function listVersionComments(db: Database, projectId: unknown, title: unknown): PlanComment[] {
  const v = versionOf(db, projectId, title);
  return (db.query(
    `SELECT * FROM plan_version_comments WHERE project_id = ? AND title_key = ? ORDER BY created_at, rowid`,
  ).all(v.projectId, v.key) as CommentRow[]).map(shown);
}

/** `author` is the signer the server read off the request, never a field of the body. */
export function addVersionComment(
  db: Database, author: string, input: Record<string, unknown>, isPathAllowed?: (path: string) => boolean,
): { comment: PlanComment; title: string } {
  const v = versionOf(db, input.projectId, input.title);
  const content = typeof input.content === "string" ? input.content.trim() : "";
  // The filter of a card's attachments: absolute paths in the allowed folders.
  const media = (allowedMedia(input.media, isPathAllowed) ?? []).slice(0, MAX_MEDIA);
  if (!content && media.length === 0) throw new PlanError("invalid_input", "content is required");
  const id = crypto.randomUUID();
  db.query(`INSERT INTO plan_version_comments (id, project_id, title_key, author, content, media, created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(id, v.projectId, v.key, author, content || "(allegato)", media.length ? JSON.stringify(media) : null, new Date().toISOString());
  return { comment: shown(db.query(`SELECT * FROM plan_version_comments WHERE id = ?`).get(id) as CommentRow), title: v.title };
}
