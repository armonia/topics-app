/**
 * Routes of the sidebar folders. Every write answers with the whole tree as the
 * caller sees it, and tells the other windows that it changed.
 *
 * A folder is seen by the rule of a project (org, owner, incognito): for anyone
 * else it, what is inside it and its rows do not exist.
 *
 *   GET    /api/sidebar-folders
 *   POST   /api/sidebar-folders          {name, parentId?, color?, icon?, items?}
 *   POST   /api/sidebar-folders/move     {ref: {folder}|{item}, folderId, before?}
 *   PATCH  /api/sidebar-folders/:id      {name?, color?, icon?, open?}
 *   DELETE /api/sidebar-folders/:id      what it held goes one level up
 */
import type { AppContext, RouteHandler } from "../types";
import type { FolderEntryRef, SidebarFolderTree } from "../../shared/sidebar-folders";
import { createFolder, deleteFolder, FolderRefusedError, hiddenFolders, loadFolderTree, moveInFolders, updateFolder, type FolderPatch } from "../services/sidebar-folders";
import { actingPersonId, installationOrgId } from "../../scripts/lib/orgs";
import { osservatoreDaDispositivo, vedeProgetto, visibilitaDi } from "../lib/project-visibility";
import { stripCtrl } from "../lib/strip-ctrl";

const NAME_MAX = 200;
const ICON_MAX = 16;
const KEY_MAX = 4096;
const ITEMS_MAX = 500;
const COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

export function createSidebarFoldersRouter(ctx: AppContext): RouteHandler {
  const { db, json, readJSON, matchRoute, errorResponse, projectStore, broadcastToAll } = ctx;

  const viewer = (req: Request) => osservatoreDaDispositivo(db as never, ctx.requestIdentity?.(req)?.deviceId ?? null);

  /** True for a folder the caller may not see: it answers like one that is not there. */
  const hiddenFrom = (req: Request, id: unknown): boolean => typeof id === "string" && hiddenFolders(db, viewer(req)).has(id);

  /**
   * The folders and rows the caller can see: a hidden folder, a project they may not see, an archived
   * project, a chat that is gone, archived or moved into a project are left
   * out. Their rows stay stored, so a restore puts them back where they were.
   */
  function shownTree(req: Request): SidebarFolderTree {
    const tree = loadFolderTree(db);
    if (tree.folders.length === 0 && tree.items.length === 0) return tree;
    const who = viewer(req);
    const hidden = hiddenFolders(db, who);
    const projects = new Map(projectStore.list({ archived: false }).concat(projectStore.list({ archived: true })).map((p) => [p.path, p]));
    const chats = new Set(
      (db.query("SELECT id FROM topics WHERE archived = 0 AND (project_path IS NULL OR project_path = '')").all() as { id: string }[]).map((t) => t.id),
    );
    return {
      folders: tree.folders.filter((f) => !hidden.has(f.id)),
      items: tree.items.filter(({ key, folderId }) => {
        if (hidden.has(folderId)) return false;
        if (!key.startsWith("project:")) return chats.has(key);
        const project = projects.get(key.slice("project:".length));
        return !project || (!project.archived && vedeProgetto(who, visibilitaDi(project)));
      }),
    };
  }

  const changed = (req: Request, extra: Record<string, unknown> = {}, status = 200) => {
    broadcastToAll({ type: "sidebar-folders:updated" });
    return json({ ...shownTree(req), ...extra }, status);
  };

  const refused = (err: unknown) => {
    if (err instanceof FolderRefusedError) return errorResponse(err.reason === "unknown_folder" ? 404 : 409, `cannot move the folder: ${err.reason}`);
    throw err;
  };

  /** `undefined` for a ref that is neither a folder nor a usable row. */
  function entryRef(raw: unknown): FolderEntryRef | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const { folder, item } = raw as { folder?: unknown; item?: unknown };
    if (typeof folder === "string" && folder) return { folder };
    if (typeof item === "string" && item && item.length <= KEY_MAX) return { item };
    return undefined;
  }

  /** A project row is named by its path; anything else must be a chat with no project. */
  function canBeFiled(key: string): boolean {
    if (key.startsWith("project:")) return key.length > "project:".length;
    return !!db.query("SELECT 1 FROM topics WHERE id = ? AND (project_path IS NULL OR project_path = '')").get(key);
  }

  /** The cosmetic fields of a create or a patch, or why they are refused. */
  function looks(body: Record<string, unknown>): { patch: FolderPatch } | { error: string } {
    const patch: FolderPatch = {};
    if (body.name !== undefined) {
      const name = stripCtrl(body.name);
      if (!name) return { error: "name required" };
      if (name.length > NAME_MAX) return { error: `name too long (max ${NAME_MAX})` };
      patch.name = name;
    }
    if (body.color !== undefined) {
      const color = body.color === null ? null : stripCtrl(body.color);
      if (body.color !== null && (color === null || !COLOR_REGEX.test(color))) return { error: "color must be #RRGGBB or null" };
      patch.color = color;
    }
    if (body.icon !== undefined) {
      const icon = body.icon === null ? null : stripCtrl(body.icon);
      if (body.icon !== null && !icon) return { error: "icon cannot be empty (use null to clear)" };
      if (icon && icon.length > ICON_MAX) return { error: `icon too long (max ${ICON_MAX})` };
      patch.icon = icon;
    }
    if (body.open !== undefined) {
      if (typeof body.open !== "boolean") return { error: "open must be a boolean" };
      patch.open = body.open;
    }
    return { patch };
  }

  return async function sidebarFoldersRouter(req, _url, pathname, method) {
    if (pathname === "/api/sidebar-folders") {
      if (method === "GET") return json(shownTree(req));
      if (method !== "POST") return null;
      const body = await readJSON(req);
      if (!body) return errorResponse(400, "body required");
      const parsed = looks(body);
      if ("error" in parsed) return errorResponse(400, parsed.error);
      if (!parsed.patch.name) return errorResponse(400, "name required");
      if (body.parentId != null && typeof body.parentId !== "string") return errorResponse(400, "parentId must be a folder id or null");
      const items: unknown = body.items ?? [];
      if (!Array.isArray(items) || items.length > ITEMS_MAX || !items.every((k) => typeof k === "string" && k.length <= KEY_MAX && canBeFiled(k))) {
        return errorResponse(400, "items must be projects or chats with no project");
      }
      if (hiddenFrom(req, body.parentId)) return errorResponse(404, "Folder not found");
      try {
        const folderId = createFolder(db, {
          name: parsed.patch.name,
          parentId: body.parentId ?? null,
          color: parsed.patch.color ?? null,
          icon: parsed.patch.icon ?? null,
          items: items as string[],
          // Stamped like a new project (`routes/projects.ts`).
          orgId: installationOrgId(db as never),
          ownerPersonId: actingPersonId(db as never, ctx.requestIdentity?.(req)?.deviceId ?? null),
        });
        return changed(req, { folderId }, 201);
      } catch (err) {
        return refused(err);
      }
    }

    if (pathname === "/api/sidebar-folders/move" && method === "POST") {
      const body = await readJSON(req);
      if (!body) return errorResponse(400, "body required");
      const ref = entryRef(body.ref);
      if (!ref) return errorResponse(400, "ref must be {folder} or {item}");
      if ("item" in ref && !canBeFiled(ref.item)) return errorResponse(400, "only projects and chats with no project go in a folder");
      if (body.folderId != null && typeof body.folderId !== "string") return errorResponse(400, "folderId must be a folder id or null");
      if (("folder" in ref && hiddenFrom(req, ref.folder)) || hiddenFrom(req, body.folderId)) return errorResponse(404, "Folder not found");
      try {
        moveInFolders(db, ref, body.folderId ?? null, entryRef(body.before) ?? null);
        return changed(req);
      } catch (err) {
        return refused(err);
      }
    }

    const params = matchRoute(pathname, "/api/sidebar-folders/:id");
    if (params && (method === "PATCH" || method === "DELETE") && hiddenFrom(req, params.id)) return errorResponse(404, "Folder not found");
    if (params && method === "PATCH") {
      const body = await readJSON(req);
      if (!body) return errorResponse(400, "body required");
      const parsed = looks(body);
      if ("error" in parsed) return errorResponse(400, parsed.error);
      if (!updateFolder(db, params.id, parsed.patch)) return errorResponse(404, "Folder not found");
      return changed(req);
    }
    if (params && method === "DELETE") {
      if (!deleteFolder(db, params.id)) return errorResponse(404, "Folder not found");
      return changed(req);
    }
    return null;
  };
}
