import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const PROJECT_MARKERS = [
  ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml",
  "Makefile", "README.md", "tsconfig.json", "requirements.txt", "Dockerfile",
  "index.html", "server.ts", "server.py", "server.js",
];
export const SKIP_DIRS = new Set(["node_modules", "memory", "backups", "test-results"]);

/**
 * The projects listed inside the workspace of the app's data folder: direct
 * children that carry a project marker. A SOURCE and not a detail of the path
 * resolver: the board index (`/api/all-boards/projects`) shows these folders, so
 * the allowlist that serves their files has to accept them too.
 */
export function scanWorkspaceProjects(workspaceDir: string): string[] {
  try {
    if (!existsSync(workspaceDir)) return [];
    return readdirSync(workspaceDir, { withFileTypes: true })
      .filter((e) => {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) return false;
        const dir = join(workspaceDir, e.name);
        return PROJECT_MARKERS.some((m) => existsSync(join(dir, m)));
      })
      .map((e) => join(workspaceDir, e.name));
  } catch {
    return [];
  }
}
