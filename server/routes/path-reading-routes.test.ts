/**
 * Every route that takes a path from the client is listed here with the check it
 * goes through, or with why it opens no content. A new one, or one whose check
 * goes away, turns this red.
 * @covers PERMPOL-13
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PARAM = /searchParams\.get\("(path|file|filePath|dir|cwd|from|repo|root|projectPath)"\)|\bbody\??\.(path|filePath|file|from|to|oldPath|newPath|dirPath|dir|cwd|files|contextFiles|attachments|projectPath|media)\b/;
const ROUTE = /pathname === "([^"]+)"|matchRoute\(pathname, "([^"]+)"/;

/** The check the block of the route must call. */
const CHECKED: Record<string, RegExp> = {
  "files.ts helpers": /resolveProjectPath/,
  "files.ts /api/files": /resolveProjectPath/,
  "files.ts /api/files/search": /resolveProjectPath\(join/,
  "files.ts /api/files/content": /resolveProjectPath/,
  "files.ts /api/files/save": /resolveProjectPath/,
  "files.ts /api/files/apply-edit": /resolveProjectPath/,
  "files.ts /api/files/undo-edit": /resolveProjectPath/,
  "files.ts /api/files/flat": /resolveProjectPath|queryPath/,
  "files.ts /api/files/rename": /holdsProtected/,
  "files.ts /api/files/move": /holdsProtected/,
  "files.ts /api/files/copy": /holdsProtected/,
  "files.ts /api/git/diff": /holdsProtected/,
  "files.ts /api/git/hunks": /holdsProtected/,
  "files.ts /api/git/show": /holdsProtected/,
  "files.ts /api/git/line-changes": /holdsProtected/,
  "media.ts /api/media": /isPathAllowed.*resolveProjectPath/,
  "nodes.ts /api/nodes/delegated-runs/:id/bundle": /isOffLimits/,
  "outbound.ts /api/sessions/:sessionKey/outbound/mail": /attachment/,
};

/** Takes a path and hands out no content of a file: names, records, writes git or the database makes. */
const NO_CONTENT: string[] = [
  "chat-move.ts helpers", "nodes-primary.ts helpers", "transcript-import.ts helpers",
  "e2e.ts /api/test/background-shell", "e2e.ts /api/test/reasoning-helper",
  "files.ts /api/git/apply-hunks", "files.ts /api/git/checkout", "files.ts /api/git/log", "files.ts /api/git/commit-files", "files.ts /api/git/commit",
  "files.ts /api/git/create-branch", "files.ts /api/git/delete-branch", "files.ts /api/git/remote-add", "files.ts /api/git/remote-remove",
  "mcp.ts /api/skills/load", "media.ts /api/media-cleanup/removed", "media.ts /api/context-file",
  "processes.ts /api/scripts/run",
  "projects.ts /api/projects", "projects.ts /api/projects/icon", "projects.ts /api/projects/resolve-open", "projects.ts /api/projects/quota-limit",
  "providers.ts /api/providers/cli/configure",
  "tasks-board.ts /api/boards/:projectId/tasks", "tasks-board.ts /api/boards/:projectId/tasks/:taskId/comments",
  "tasks.ts /api/sessions/:sessionKey/tasks/:taskId/comments", "tasks.ts /api/sessions/:sessionKey/mail-waits",
  "terminal.ts /api/terminal/sessions", "terminal.ts /api/sessions/:sessionKey/agents/:agentId/wait",
  "topics-commands.ts /api/open-project", "topics-update.ts /api/topics/:id",
  "topics.ts /api/topics", "topics.ts /api/topics/bulk-archive", "topics.ts /api/sessions/:sessionKey/move-to-project", "topics.ts /api/test/seed-message",
  "usage.ts /api/usage/people/merge",
  "worktrees.ts /api/worktrees/relocate", "worktrees.ts /api/worktrees/placement", "worktrees.ts /api/worktrees/unregister",
];

/** `file route` of every handler block that reads a path, with the text of the block. */
function pathRoutes(): Map<string, string> {
  const found = new Map<string, string>();
  const root = import.meta.dir;
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts") || /\.test\.ts$|fixture|test-support/.test(file)) continue;
    let route = "helpers";
    let block: string[] = [];
    const close = () => {
      const text = block.join("\n");
      const key = `${file.replace(/\\/g, "/")} ${route}`;
      if (PARAM.test(text)) found.set(key, `${found.get(key) ?? ""}\n${text}`);
      block = [];
    };
    for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
      const next = ROUTE.exec(line);
      if (next) { close(); route = next[1] ?? next[2]!; }
      block.push(line);
    }
    close();
  }
  return found;
}

describe("routes that take a path from the client", () => {
  const routes = pathRoutes();

  test("each is listed, with its check or with why it needs none", () => {
    expect([...routes.keys()].filter((key) => !CHECKED[key] && !NO_CONTENT.includes(key))).toEqual([]);
  });

  test("the listed check is still in the route", () => {
    expect(Object.entries(CHECKED).filter(([key, check]) => !check.test(routes.get(key) ?? "")).map(([key]) => key)).toEqual([]);
  });
});
