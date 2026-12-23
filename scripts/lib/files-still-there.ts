import { statSync } from "node:fs";

/**
 * The mtime of each listed file, without the ones deleted since the listing. Live folders lose files while a long
 * scan runs: on 2026-12-23 one deleted screenshot threw ENOENT and the whole disk check, report included, died there.
 */
export function filesStillThere(paths: readonly string[]): { id: string; mtimeMs: number }[] {
  return paths.flatMap((path) => {
    try {
      return [{ id: path, mtimeMs: statSync(path).mtimeMs }];
    } catch {
      return [];
    }
  });
}
