import { mkdirSync } from "node:fs";
import { basename } from "node:path";
import { expect, type APIRequestContext } from "@playwright/test";
import { canonicalTmpRoot, E2E_BASE } from "./test-server";

/** A stable folder for a spec's own board; its basename is the label the board shows. */
export function boardProjectPath(name: string): string {
  return `${canonicalTmpRoot()}/e2e-boards/${name}`;
}

/**
 * A card can only be created on a board that belongs to a project
 * (KANBAN-BOARD-TARGET-01), so a spec that wants a board of its own registers
 * the project first: the folder on disk, then the registry row. The board id is
 * `projectIdForPath(path)`. Safe to call again for the same folder.
 */
export async function registerBoardProject(request: APIRequestContext, path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  const listed = await request.get(`${E2E_BASE}/api/projects`);
  expect(listed.ok(), `list projects: ${listed.status()}`).toBe(true);
  const body = (await listed.json()) as Array<{ path: string }> | { projects: Array<{ path: string }> };
  if ((Array.isArray(body) ? body : body.projects).some((p) => p.path === path)) return;
  const name = basename(path);
  const res = await request.post(`${E2E_BASE}/api/projects`, {
    data: { name, path, slug: `${name.toLowerCase()}-${Date.now().toString(36)}` },
  });
  expect(res.ok(), `register ${path}: ${res.status()}`).toBe(true);
}
