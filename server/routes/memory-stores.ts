/**
 * `GET  /api/memory-stores`                         → { stores, problems } (T6, see `../memory/stores.ts`)
 * `GET  /api/memory-stores/recall?q=&session=`      → { results } over the `source` stores only, capped in characters (CTX-MEM-01)
 * `POST /api/handoffs`                             { fromSession?, toSession?, toCard?, body } → the stored handoff (CTX-MEM-02)
 * `GET  /api/handoffs/next?session=&card=`          → { handoff } delivered once, only on an exact id match; null otherwise
 * `GET  /api/handoffs`                              → { handoffs } waiting first, for System › Memories
 * `POST /api/memory-stores/retire`                  { system } → archive an outside system declared `retired` in `memory-stores.json` (data folder moved to a dated archive, its hooks removed after a copy; nothing deleted)
 * `GET  /api/memory-stores/search?q=<word>`         → { results } (SYSTEM-05: one deposit search, no external service)
 * `GET  /api/memory-stores/turn?agent=<id>`          → [{ store, path, content }]: the indexes that agent receives, scope applied
 * `GET  /api/memory-stores/docs-search?q=&limit=`    → { results, stats }: BM25 ranked chunks, incremental index (replaces the external docs-index sidecar)
 * `GET  /api/memory-stores/docs-stats`                → { documents, chunks, rebuilt }; `POST docs-reindex` rebuilds from scratch. Extra folders/files: env `TOPICS_DOCS_EXTRA_PATHS` (colon-separated)
 * `GET  /api/memory-stores/:id/cards/:file`         → { content }
 * `POST /api/memory-stores/:id/cards/:file`         { content } → write with backup
 * `POST /api/memory-stores/:id/cards/:file/archive` → move the card into the store's ARCHIVE.md, with backup
 *
 * `:id` is a store id as `discoverStores` names it (`agent:<id>` or
 * `project:<slug>`), never a filesystem path: every write resolves it back to
 * a known store's own folder first, so the request body is never the
 * authority over which folder gets written to.
 */
import { readFileSync } from "fs";
import { readAgents, registryHome } from "../agents/registry";
import { homedir } from "os";
import { join } from "path";
import { retireSystem } from "../memory/retire";
import type { AppContext, RouteHandler } from "../types";
import { createHandoff, listHandoffs, takeNextHandoff } from "../memory/handoff";
import { readRolesConfig, roleOf } from "../memory/roles";
import { recall } from "../memory/recall";
import { docsIndex } from "../memory/docs-index";
import {
  archiveCard,
  claudeProjectsHome,
  discoverStores,
  readCard,
  readMemoryStoresConfig,
  searchStores,
  storeProblems,
  storesForTurn,
  writeCard,
  type MemoryStore,
} from "../memory/stores";

function extraDocsPaths(): string[] {
  return (process.env.TOPICS_DOCS_EXTRA_PATHS ?? "")
    .split(":")
    .map((p) => p.trim().replace(/^~(?=\/|$)/, homedir()))
    .filter(Boolean);
}

export interface MemoryStoresDeps {
  /** The channel engine's home, where `engine.json` (agents + grants) lives. Same resolver as `/api/agent-config`. */
  engineHome: () => string;
  expand: (p: string) => string;
}

export function defaultMemoryStoresDeps(env: Record<string, string | undefined> = process.env): MemoryStoresDeps {
  return { engineHome: () => registryHome(env), expand: (p) => p.replace(/^~(?=\/|$)/, homedir()) };
}

export function loadStores(deps: MemoryStoresDeps): MemoryStore[] {
  const home = deps.engineHome();
  const agents = readAgents(home, deps.expand);
  const config = readMemoryStoresConfig(home);
  return discoverStores(agents, { claudeProjectsHome: claudeProjectsHome(), config });
}

export function createMemoryStoresRouter(ctx: Pick<AppContext, "json" | "db">, deps: MemoryStoresDeps = defaultMemoryStoresDeps()): RouteHandler {
  return async function memoryStoresRouter(req, url, pathname, method) {
    if (pathname === "/api/handoffs" || pathname === "/api/handoffs/next") {
      if (method === "POST" && pathname === "/api/handoffs") {
        let body: Record<string, unknown>;
        try {
          body = await req.json();
        } catch {
          return ctx.json({ error: "invalid JSON body" }, 400);
        }
        if (typeof body.body !== "string" || !body.body.trim()) return ctx.json({ error: "body required" }, 400);
        const str = (v: unknown) => (typeof v === "string" && v ? v : null);
        const toSession = str(body.toSession);
        const toCard = str(body.toCard);
        // A handoff to a card that does not exist waits for nobody.
        if (toCard && !ctx.db.query("SELECT 1 FROM tasks WHERE id = ?").get(toCard)) return ctx.json({ error: "unknown card" }, 404);
        return ctx.json(createHandoff(ctx.db, { fromSession: str(body.fromSession), toSession, toCard, body: body.body }));
      }
      if (method === "GET" && pathname === "/api/handoffs/next") {
        const handoff = takeNextHandoff(ctx.db, { session: url.searchParams.get("session"), card: url.searchParams.get("card") });
        return ctx.json({ handoff });
      }
      if (method === "GET" && pathname === "/api/handoffs") return ctx.json({ handoffs: listHandoffs(ctx.db) });
      return null;
    }
    if (!pathname.startsWith("/api/memory-stores")) return null;

    if (method === "GET" && pathname === "/api/memory-stores") {
      const stores = loadStores(deps);
      const config = readRolesConfig(deps.engineHome());
      return ctx.json({ stores: stores.map((st) => ({ ...st, role: roleOf(st, config) })), problems: stores.flatMap(storeProblems), outside: config.outside });
    }

    if (method === "POST" && pathname === "/api/memory-stores/retire") {
      let body: { system?: unknown };
      try {
        body = await req.json();
      } catch {
        return ctx.json({ error: "invalid JSON body" }, 400);
      }
      const home = deps.engineHome();
      const outsideSystem = readRolesConfig(home).outside.find((o) => o.id === body.system);
      if (!outsideSystem) return ctx.json({ error: "unknown system" }, 404);
      if (outsideSystem.role !== "retired") return ctx.json({ error: "system is not marked retired in memory-stores.json" }, 409);
      try {
        const res = retireSystem({
          dataDir: outsideSystem.dataDir ? deps.expand(outsideSystem.dataDir) : undefined,
          archiveRoot: join(home, "memory-archive"),
          settingsFile: outsideSystem.settingsFile ? deps.expand(outsideSystem.settingsFile) : undefined,
          hookMarker: outsideSystem.hookMarker ?? outsideSystem.id,
        });
        return ctx.json({ ok: true, ...res });
      } catch (err) {
        return ctx.json({ error: (err as Error).message }, 400);
      }
    }

    if (method === "GET" && pathname === "/api/memory-stores/recall") {
      const results = recall(loadStores(deps), readRolesConfig(deps.engineHome()), url.searchParams.get("q") ?? "");
      return ctx.json({ results });
    }

    if (method === "GET" && pathname === "/api/memory-stores/search") {
      const q = url.searchParams.get("q") ?? "";
      return ctx.json({ results: searchStores(loadStores(deps), q) });
    }

    if (method === "GET" && pathname === "/api/memory-stores/docs-search") {
      const stats = docsIndex.refresh(loadStores(deps), extraDocsPaths());
      const limit = Number(url.searchParams.get("limit")) || 10;
      return ctx.json({ results: docsIndex.search(url.searchParams.get("q") ?? "", limit), stats });
    }

    if (method === "GET" && pathname === "/api/memory-stores/docs-stats") {
      return ctx.json(docsIndex.refresh(loadStores(deps), extraDocsPaths()));
    }

    if (method === "POST" && pathname === "/api/memory-stores/docs-reindex") {
      docsIndex.reset();
      return ctx.json({ ok: true, ...docsIndex.refresh(loadStores(deps), extraDocsPaths()) });
    }

    if (method === "GET" && pathname === "/api/memory-stores/turn") {
      const agentId = url.searchParams.get("agent") ?? "";
      if (!agentId) return ctx.json({ error: "agent required" }, 400);
      const blocks: { store: string; path: string; content: string }[] = [];
      for (const store of storesForTurn(agentId, loadStores(deps))) {
        if (!store.index) continue;
        let content = "";
        try {
          content = readFileSync(store.index.path, "utf8");
        } catch {
          continue;
        }
        if (content.trim()) blocks.push({ store: store.id, path: store.index.path, content });
      }
      return ctx.json(blocks);
    }

    const cardMatch = /^\/api\/memory-stores\/([^/]+)\/cards\/([^/]+)(\/archive)?$/.exec(pathname);
    if (!cardMatch) return null;
    const [, storeId, file, archiveSuffix] = cardMatch;
    const store = loadStores(deps).find((s) => s.id === decodeURIComponent(storeId!));
    if (!store) return ctx.json({ error: "unknown store" }, 404);
    const cardFile = decodeURIComponent(file!);

    if (method === "GET" && !archiveSuffix) {
      return ctx.json({ content: readCard(store.path, cardFile) });
    }
    if (method === "POST" && archiveSuffix) {
      try {
        const res = archiveCard(store.path, cardFile);
        return ctx.json({ ok: true, archivePath: res.archivePath, backup: res.backup });
      } catch (err) {
        return ctx.json({ error: (err as Error).message }, 400);
      }
    }
    if (method === "POST" && !archiveSuffix) {
      let body: { content?: unknown };
      try {
        body = await req.json();
      } catch {
        return ctx.json({ error: "invalid JSON body" }, 400);
      }
      if (typeof body.content !== "string") return ctx.json({ error: "content required" }, 400);
      try {
        const res = writeCard(store.path, cardFile, body.content);
        return ctx.json({ ok: true, backup: res.backup });
      } catch (err) {
        return ctx.json({ error: (err as Error).message }, 400);
      }
    }
    return null;
  };
}
