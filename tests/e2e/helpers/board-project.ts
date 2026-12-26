import type { APIRequestContext } from "@playwright/test";
import { expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { basename } from "node:path";
import { projectIdForPath } from "../../../shared/board";
import { E2E_BASE } from "./test-server";

const boardFolders = new Map<string, string>();

/** The board id of a project folder, remembered so `ensureBoardProject` can register it. */
export function boardIdFor(dir: string): string {
  const id = projectIdForPath(dir);
  boardFolders.set(id, dir);
  return id;
}

/**
 * Cards are only accepted on the board of a project the server knows, so the
 * project behind `boardId` has to exist before the first card (KANBAN-BOARD-TARGET-01).
 * The server refuses a second registration with 409. The slug comes from the board
 * id, which carries the folder's hash, so that conflict means it is already there.
 */
export async function ensureBoardProject(request: APIRequestContext, boardId: string): Promise<void> {
  if (boardId === "_none" || boardId === "_auto") return;
  const dir = boardFolders.get(boardId);
  if (!dir) throw new Error(`no folder declared for board ${boardId}: derive the id with boardIdFor`);
  mkdirSync(dir, { recursive: true });
  const name = basename(dir);
  const slug = boardId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug, path: dir } });
  expect(res.ok() || res.status() === 409, await res.text()).toBe(true);
}
