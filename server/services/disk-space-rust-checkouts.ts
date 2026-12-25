import type { Database } from "bun:sqlite";
import { cargoTargetDir } from "./worktree-for-agent";
import { worktreeRootDir } from "./worktree-root";

/** Where Rust may have been built for the projects Topics knows: their checkouts, and the folder their agents share. */
export function rustCheckouts(db: Database): { checkouts: () => string[]; shared: () => string[] } {
  const column = (sql: string) => (db.query(sql).all() as { value: string | null }[]).flatMap((r) => (r.value ? [r.value] : []));
  return {
    checkouts: () => [...new Set(column("SELECT path AS value FROM projects UNION SELECT abs_path AS value FROM worktrees"))],
    shared: () => column("SELECT slug AS value FROM projects").map((slug) => cargoTargetDir(worktreeRootDir(), slug)),
  };
}
