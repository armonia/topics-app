/** What only the running app knows about its folders: where the projects are, and who works in each worktree. */
import type { Database } from "bun:sqlite";
import type { DiskWriter } from "../../shared/disk-map";
import { isWithin, type CatalogRoot } from "../lib/disk-map-catalog";
import { worktreeRootDir } from "./worktree-root";

export function knownDiskRoots(db: Database, dataDir: string): CatalogRoot[] {
  const paths = (db.query("SELECT path FROM projects").all() as { path: string | null }[]).flatMap((r) => (r.path ? [r.path] : []));
  return [
    { use: "projects", path: worktreeRootDir() },
    ...paths.map((path) => ({ use: "projects", path })),
    { use: "agents", path: dataDir },
  ];
}

interface WorktreeRow { id: string; path: string; project: string }

/** Worktree first (its card and chat), else the project whose folder contains the path. */
export function diskWriterOf(db: Database): (path: string) => DiskWriter | null {
  return (path) => {
    const worktree = (db.query("SELECT w.id, w.abs_path AS path, p.name AS project FROM worktrees w JOIN projects p ON p.id = w.project_id").all() as WorktreeRow[])
      .find((w) => isWithin(w.path, path));
    if (worktree) {
      const card = db.query(`SELECT t.id, t.text AS title FROM task_attempts a JOIN tasks t ON t.id = a.task_id
        WHERE a.worktree_id = ? ORDER BY a.idx DESC LIMIT 1`).get(worktree.id) as { id: string; title: string } | null;
      const chat = db.query("SELECT id, name FROM topics WHERE worktree_id = ? LIMIT 1").get(worktree.id) as { id: string; name: string } | null;
      return { project: worktree.project, ...(card && { card }), ...(chat && { chat }) };
    }
    const project = (db.query("SELECT name, path FROM projects").all() as { name: string; path: string | null }[])
      .filter((p) => p.path && isWithin(p.path, path))
      .sort((a, b) => b.path!.length - a.path!.length)[0];
    return project ? { project: project.name } : null;
  };
}
