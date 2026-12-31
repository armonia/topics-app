/**
 * The home folder, for the desktop app of this machine (HOME-FILE-01..08).
 *
 * A router of its own, with a boundary of its own: nothing here goes through the
 * project routes and nothing of theirs comes through here. The door is checked
 * once, before any route is looked at, so a route added below is born closed.
 */
import { randomBytes } from "node:crypto";
import { extname, join, sep } from "node:path";
import type { AppContext, RouteHandler } from "../types";
import { homeDir } from "../lib/broad-cwd";
import { fileManagerCommand, fileManagerFailed } from "../lib/file-manager";
import { createHomeGrants, HOME_FILES_HEADER } from "../lib/home-files-grant";
import { HomeFileError, type HomeFileCode } from "../lib/home-files-path";
import { HOME_FILES_SYSTEM, PERMISSION_PANELS, spotlightQuery, type HomeFilesSystem } from "../lib/home-files-system";
import { createHomeDisk, DiskWaiting, type HomeDisk } from "../lib/home-files-thread";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { isSignedByThisApp, personOnlyBody } from "../lib/person-signature";
import { SESSION_TOKEN_HEADER } from "../../scripts/lib/bridge/session-token";
import { cameFromThisMachine } from "../lib/tunnel";
import { carriesAgentCredential } from "../services/visual-ok-gate";

interface HomeFilesDeps {
  root: () => string;
  now: () => number;
  system: HomeFilesSystem;
  disk: HomeDisk;
}

const PREFIX = "/api/home-files/";

const STATUS: Partial<Record<HomeFileCode, number>> = {
  outside_home: 403, macos_permission: 403, no_access: 403, secret_file: 403, topics_secret: 403,
  not_found: 404, exists: 409, changed_on_disk: 409, into_itself: 409, other_disk: 409, special_file: 409, unfinished_save: 409, no_space: 507,
  too_large: 413, not_text: 415,
};

/** What the page may draw from raw bytes. Everything else travels as an attachment nobody interprets. */
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
  ".bmp": "image/bmp", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".flac": "audio/flac",
};

/** The undo is offered while a message is on the screen; the item stays in the Trash anyway. */
const UNDO_KEPT = 500;
/** How many answers of the index the boundary looks at. */
const INDEXED_MAX = 2_000;

/** The folders macOS opens one by one; for anything else only full access to the disk helps. */
const GATED_FOLDERS = ["Desktop", "Documents", "Downloads"];

export function createHomeFilesRouter(ctx: Pick<AppContext, "db" | "json">, given: Partial<HomeFilesDeps> = {}): RouteHandler {
  const { json } = ctx;
  const root = given.root ?? homeDir;
  const now = given.now ?? Date.now;
  const system = given.system ?? HOME_FILES_SYSTEM;
  const disk = given.disk ?? createHomeDisk();
  const grants = createHomeGrants();
  const undo = new Map<string, { trashed: string; original: string }>();

  const refuse = (error: unknown, path?: unknown): Response => {
    if (error instanceof DiskWaiting) return json({ error: "the system is waiting for an answer", code: "macos_waiting" }, 503);
    if (!(error instanceof HomeFileError)) throw error;
    const gated = typeof path === "string" && GATED_FOLDERS.some((name) => isInsideDir(path, join(root(), name)));
    return json({
      error: error.message, code: error.code,
      ...(error.code === "macos_permission" ? { panel: gated ? "files" : "disk" } : {}),
    }, STATUS[error.code] ?? 400);
  };

  /** One after the other, each with its own outcome: one refused item does not stop the rest. */
  async function each<R>(items: string[], act: (item: string) => Promise<R>): Promise<{ done: R[]; failed: { item: string; code: string }[] }> {
    const done: R[] = [];
    const failed: { item: string; code: string }[] = [];
    for (const item of items) {
      try { done.push(await act(item)); } catch (error) {
        if (error instanceof HomeFileError) failed.push({ item, code: error.code });
        else if (error instanceof DiskWaiting) failed.push({ item, code: "macos_waiting" });
        else throw error;
      }
    }
    return { done, failed };
  }

  async function throwAway(path: string): Promise<{ id: string; path: string; undoable: boolean }> {
    const entry = await disk.run("entry", root(), path);
    const outcome = await system.trash(entry);
    if (!outcome.ok) throw new HomeFileError("trash_refused", outcome.error);
    const id = randomBytes(8).toString("hex");
    if (outcome.target) {
      undo.set(id, { trashed: outcome.target, original: entry });
      if (undo.size > UNDO_KEPT) undo.delete(undo.keys().next().value!);
    }
    return { id, path: entry, undoable: !!outcome.target };
  }

  async function putBack(id: string): Promise<{ id: string; path: string }> {
    const item = undo.get(id);
    if (!item) throw new HomeFileError("not_found");
    await disk.run("restore", root(), item.trashed, item.original);
    undo.delete(id);
    return { id, path: item.original };
  }

  async function reveal(path: string, open: boolean): Promise<Response> {
    const { real, plain } = await disk.run("showable", root(), path);
    // `open` is for a folder that is certainly only a folder: on anything else it would start an application.
    const command = fileManagerCommand(open ? "open" : "reveal", real, system.platform, open && plain);
    if (!command) throw new HomeFileError("bad_name");
    const { code } = await system.run(command);
    if (fileManagerFailed(code, system.platform)) throw new HomeFileError("failed");
    return json({ ok: true });
  }

  async function search(folder: string, q: string): Promise<unknown> {
    const within = await disk.run("searchable", root(), folder);
    if (q.length < 2) return [];
    if (system.platform !== "darwin") return disk.run("walk", root(), within, q);
    const { stdout } = await system.run(["/usr/bin/mdfind", "-0", "-onlyin", within, spotlightQuery(q)]);
    // Shorter paths first: the nearest result is the one meant, and the boundary looks at a bounded number.
    const depth = (path: string): number => path.split(sep).length;
    const paths = stdout.split("\0").filter(Boolean).sort((a, b) => depth(a) - depth(b)).slice(0, INDEXED_MAX);
    return disk.run("found", root(), within, paths);
  }

  /** Reads a file; if a save of it was cut in half, that is finished first. */
  async function whole<R>(path: string, act: () => Promise<R>): Promise<R> {
    try { return await act(); } catch (error) {
      if (!(error instanceof HomeFileError) || error.code !== "unfinished_save") throw error;
      await disk.run("finish", root(), path);
      return act();
    }
  }

  async function raw(path: string): Promise<Response> {
    const bytes = await whole(path, () => disk.run("bytes", root(), path));
    const type = MIME[extname(path).toLowerCase()];
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        "Content-Type": type ?? "application/octet-stream", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "no-store",
        ...(type ? {} : { "Content-Disposition": "attachment" }),
      },
    });
  }

  async function thumbnail(path: string): Promise<Response> {
    const png = await system.thumbnail(await whole(path, () => disk.run("drawable", root(), path)), 640);
    if (!png) return new Response(null, { status: 204 });
    return new Response(png as Uint8Array<ArrayBuffer>, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
  }

  async function read(route: string, url: URL): Promise<Response | null> {
    const path = url.searchParams.get("path") ?? "";
    switch (route) {
      case "list": return new Response(await disk.run("list", root(), path, url.searchParams.get("quick") === "1"), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      case "content": return json(await whole(path, () => disk.run("text", root(), path, url.searchParams.get("confirmed") === "1")));
      case "aside": return json(await disk.run("aside", root(), path, url.searchParams.get("id") ?? "", url.searchParams.get("confirmed") === "1"));
      case "raw": return raw(path);
      case "thumbnail": return thumbnail(path);
      case "search": return json({ entries: await search(path, (url.searchParams.get("q") ?? "").trim()) });
      default: return null;
    }
  }

  async function write(route: string, body: Record<string, unknown>): Promise<Response | null> {
    const text = (key: string): string => { const v = body[key]; return typeof v === "string" ? v : ""; };
    const texts = (key: string): string[] => { const v = body[key]; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; };
    switch (route) {
      case "content": return json(await disk.run("write", root(), text("path"), text("content"), text("version")));
      case "drop-aside": await disk.run("dropAside", root(), text("path"), text("id")); return json({ ok: true });
      case "create": return json(await disk.run("create", root(), text("path"), body.kind === "folder" ? "folder" : "file"));
      case "move": return json(await disk.run("move", root(), text("from"), text("to")));
      case "copy": return json(await disk.run("copy", root(), text("from"), text("to")));
      case "trash": return json(await each(texts("paths"), throwAway));
      case "restore": return json(await each(texts("ids"), putBack));
      case "reveal": return reveal(text("path"), body.open === true);
      case "permission-panel": {
        const address = Object.hasOwn(PERMISSION_PANELS, text("panel")) ? PERMISSION_PANELS[text("panel")] : undefined;
        if (!address || system.platform !== "darwin") return json({ error: "unknown panel", code: "failed" }, 400);
        await system.run(["open", address]);
        return json({ ok: true });
      }
      default: return null;
    }
  }

  return async function homeFilesRouter(req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {
    if (!pathname.startsWith(PREFIX)) return null;
    const route = pathname.slice(PREFIX.length);

    // The door, before any route.
    if (!cameFromThisMachine(req)) return json({ error: "the files of this computer open only from the app on this computer", code: "home_files_elsewhere" }, 403);
    const agent = carriesAgentCredential(req.headers) || !!req.headers.get(SESSION_TOKEN_HEADER)?.trim();
    if (route === "unlock" && method === "POST") {
      if (agent || !(await isSignedByThisApp(req, ctx.db))) return json(personOnlyBody("Opening the home folder"), 403);
      try {
        const places = await disk.run("places", root(), system.platform);
        // A restart takes every grant away, so this comes before the first copy of each run. Nobody waits for it.
        void disk.run("sweepCopies", root()).catch(() => {});
        return json({ ...places, platform: system.platform, grant: grants.mint(now()) });
      } catch (error) { return refuse(error); }
    }
    const grant = req.headers.get(HOME_FILES_HEADER);
    if (agent || !grants.use(grant, now())) return json({ error: "the home folder is locked", code: "home_files_locked" }, 403);

    if (route === "lock" && method === "POST") {
      grants.withdraw(grant);
      return json({ ok: true });
    }
    let body: Record<string, unknown> = {};
    try {
      if (method === "GET") return await read(route, url);
      // Saving is the one PUT; everything else is a POST. A route asked with the other verb does not exist.
      if (method !== (route === "content" ? "PUT" : "POST")) return null;
      const parsed: unknown = await req.json().catch(() => null);
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
      return await write(route, body);
    } catch (error) {
      return refuse(error, url.searchParams.get("path") ?? body.path ?? body.from);
    }
  };
}
