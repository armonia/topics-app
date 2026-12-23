import { statSync } from "node:fs";

/**
 * Stats a list of paths taken a moment earlier. A path that vanished in between
 * is dropped: the folders the nightly disk check walks are written by live
 * agents, and on 2026-12-23 one deleted screenshot (ENOENT) killed the whole run.
 */
export function fileMtimes(paths: string[]): { id: string; mtimeMs: number }[] {
  return paths.flatMap((path) => {
    try {
      return [{ id: path, mtimeMs: statSync(path).mtimeMs }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
}
