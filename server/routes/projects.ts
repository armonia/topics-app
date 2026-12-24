/**
 * Routes — `/api/projects` (Phase A · migration 016)
 *
 * Surface:
 *   GET    /api/projects[?archived=true|false]  → list
 *   GET    /api/projects?path=<abs>             → lookup-or-null (200 with body=null on miss)
 *   GET    /api/projects/:id                    → single
 *   POST   /api/projects                        → create (auto-generates slug from name when omitted)
 *   PATCH  /api/projects/:id                    → update (name, color, icon, parentId + mergeMode = accorpa / separa)
 *   POST   /api/projects/:id/archive            → set archived=1
 *   POST   /api/projects/:id/restore            → set archived=0
 *   DELETE /api/projects/:id                    → row delete (refuses if any worktree exists)
 *
 * Every successful mutation broadcasts a `project:<verb>` envelope, mirrored by
 * the response. I tre che portano la RIGA INTERA (`new`/`updated`/`archived`)
 * escono da `ctx.broadcastProject`, che decide socket per socket con la stessa
 * regola dell'elenco: senza, il filtro della 092 valeva su `GET /api/projects` e
 * il broadcast subito dopo rimetteva nome e path in chiaro a chiunque fosse
 * connesso. `project:deleted` resta su `broadcastToAll` perché porta il solo id.
 *
 * Validation is structural (length caps, control-char strip, regex on slug) and
 * surfaces 400/404/409 with clear messages.
 */
import type { AppContext, RouteHandler } from "../types";
import { SlugConflictError, ProjectInUseError, ParentRefusedError } from "../services/project-store";
import { isMergeMode, type MergeMode } from "../../shared/project-family";
import type { PermissionPolicy, PublishMode } from "../../shared/types";
import { MAX_PERMISSION_RULES_CHARS, isPermissionPolicy } from "../lib/permission-policy";
import { unwatchGitDir } from "../git-watcher";
import { unwatchProjectFiles } from "../file-watcher";
import { existsSync, statSync, readFileSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";
import { resolveProjectIcon, ICON_CONTENT_TYPE } from "../lib/project-icon";
import { knownProjectDirs, topicProjectPathsOf } from "../services/known-project-dirs";
import { createProjectIconWatch } from "../services/project-icon-watch";
import { isInsideDir } from "../lib/path-containment";
import { canonicalProjectFor } from "../services/project-path-resolver";
import { worktreeRootDir } from "../services/worktree-manager";
import { osservatoreDaDispositivo, vedeProgetto, visibilitaDi } from "../lib/project-visibility";
import { resolveOsOpenPath, fsProbe } from "../lib/os-open-path";
import { installationOrgId, actingPersonId } from "../lib/orgs";
import { clientProjectPathRefused, CLIENT_PROJECT_PATH_ERROR } from "../lib/client-project-path";
import { isAbsoluteServerPath } from "../lib/absolute-path";
import { stripCtrl } from "../lib/strip-ctrl";
import { forgetSharedProjectQuota, freshProjectQuota, sharedProjectQuota } from "../usage/project-quota";
import { projectPauseInfo, continueProject, pauseUntilTomorrow, reconcilePause } from "../services/project-pause";
import { isLimitUnit, readProjectLimitSetting, type LimitUnit } from "../usage/project-limit";
import { fireProjectResumed } from "../services/turn-gate";
import type { Database } from "bun:sqlite";
import { projectIdOfFolder } from "../usage/project-folders";
import { setProjectLimit } from "../usage/project-limit";
import { QUOTA_LIMIT_CHOICES } from "../../shared/usage-shapes";
import { unpinProjectFromUiState } from "./topics-ui-state";
import { parseSessionDefaultsPatch, projectSessionDefaults, sessionDefaultsView, writeProjectSessionDefaults } from "../lib/session-defaults";
import { listProviders } from "../providers";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { worldRefusal } from "../lib/permission-widening";

/** `project:quota` to everyone (no path or name in the payload, same shape rule as `project:deleted`). */
export function broadcastQuotaState(ctx: AppContext, projectId: string, points24h: number | null): void {
  const info = projectPauseInfo(ctx.db, projectId, points24h);
  ctx.broadcastToAll({ type: "project:quota", projectId, paused: info.paused, reason: info.reason, limit: info.limit, points24h: info.points24h, measureUnit: info.measureUnit });
}

/** The limit of a project as the menu shows it: the number in its unit, and what that is in measure units. */
function limitAnswer(db: Database, projectId: string) {
  const s = readProjectLimitSetting(db, projectId);
  return { limit: s.limit, unit: s.unit, value: s.value, chosen: s.chosen };
}

/**
 * What the brake weighs for one project right now (its unit, sessions outside
 * Topics left out). A click, not a poll: it waits for a reading computed after
 * the click, in the Worker, so a limit set below the spend opens the pause at
 * once without stalling the loop. `null` when the run failed.
 */
async function currentPoints24h(db: Database, projectId: string): Promise<number | null> {
  try { return (await freshProjectQuota(db))?.data.projects.find((p) => p.projectId === projectId)?.measured24h ?? null; } catch { return null; }
}

/**
 * Last-24h points of one project from the shared minute reading, for a window
 * that only shows the pause. Every sidebar meter asks on mount and on every
 * socket reconnect, so this is a poll, not a click.
 */
function shownPoints24h(db: Database, projectId: string): number | null {
  try { return sharedProjectQuota(db)?.data.projects.find((p) => p.projectId === projectId)?.measured24h ?? null; } catch { return null; }
}

const NAME_MAX = 200;
const SLUG_REGEX = /^[a-z][a-z0-9-]{0,63}$/;
const COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
// Reasonable cap for an emoji or short string; lets multi-codepoint emoji through.
const ICON_MAX = 16;

// ── Project icon (favicon / web-manifest) resolution ─────────────────────
// Lives in ../lib/project-icon.ts (pure fs helpers, unit-tested); this route
// only gates access (allowlist + realpath containment) and serves the bytes.
// L'allowlist è ../services/known-project-dirs.ts — condivisa con le rotte dei
// file, non una copia: due copie sono due confini che divergono.

/** The icon route keeps the known-project allowlist for this long; a miss rebuilds it before denying. */
const ICON_ALLOW_TTL_MS = 5_000;
let iconAllowCache: { at: number; dirs: Set<string>; db: unknown } | null = null;
/** A window draws a few dozen projects; past this a request is not a window. */
const ICON_VERSIONS_MAX_PATHS = 512;

export function createProjectsRouter(ctx: AppContext): RouteHandler {
  const { db, json, readJSON, matchRoute, errorResponse, projectStore, broadcastToAll, broadcastProject, broadcastToProjectViewers } = ctx;

  /**
   * La riga intera esce SOLO verso chi la vede: `broadcastProject` chiede
   * `vedeProgetto` socket per socket, e a chi non vede manda la ritratta. Il
   * giro da `broadcastToAll` — un payload solo, uguale per tutte le socket — è
   * quello che consegnava nome e path di un incognito a ogni finestra connessa.
   *
   * Non è un alias per comodità: il tipo di `broadcastProject` NON ammette
   * `project:deleted`, quindi il giorno in cui qualcuno aggiunge un quinto verbo
   * la scelta fra i due canali gliela chiede il compilatore.
   */
  const emit = broadcastProject;

  /**
   * The icons some client is drawing, watched on disk: a favicon that appears,
   * changes or goes away leaves as one `project:icon` frame (see
   * `services/project-icon-watch.ts`). Fed by the two icon routes below, so
   * it covers exactly the projects on screen, whatever pane is open.
   *
   * The frame carries the project's path, so it goes only to the sockets that
   * see the project, like the row frames above: to every socket it would hand
   * an incognito project's path to an org mate. A folder with no project row
   * of its own (a topic's folder, a worktree) falls on the rule of a project
   * without an organisation: the machine and the installation's owners.
   */
  const iconWatch = createProjectIconWatch({
    push: (frame, realDir) => {
      const row = projectStore.getByPath(frame.path) ?? projectStore.getByPath(realDir);
      broadcastToProjectViewers(frame, visibilitaDi(row ?? {}));
    },
  });

  /**
   * Whether the icon of this (realpath'd) folder may be served: exact member
   * of the known-project union. The set is kept for a few seconds, and a MISS
   * rebuilds it before denying, so the cache can only confirm, never
   * crystallise a denial (rationale at the GET route below).
   */
  const iconAllowLookup = (fresh: boolean): { dirs: Set<string>; rebuilt: boolean } => {
    const now = Date.now();
    if (!fresh && iconAllowCache && iconAllowCache.db === ctx.db && now - iconAllowCache.at < ICON_ALLOW_TTL_MS) return { dirs: iconAllowCache.dirs, rebuilt: false };
    const dirs = knownProjectDirs({
      db: ctx.db,
      loadTopics: ctx.loadTopics,
      worktreeStore: ctx.worktreeStore,
      projectStore,
      workspaceDir: join(ctx.APP_DATA_DIR, "workspace"),
      // The distinct paths in SQL, not every topic hydrated with its relations
      // (~470 ms on the production database, `known-project-dirs.ts`): the
      // file routes already read it this way.
      topicProjectPaths: () => topicProjectPathsOf(ctx.db as never),
    });
    iconAllowCache = { at: now, dirs, db: ctx.db };
    return { dirs, rebuilt: true };
  };
  const iconAllowedDirs = (fresh: boolean): Set<string> => iconAllowLookup(fresh).dirs;
  /**
   * A miss rebuilds before denying, but never twice in one question: when the
   * cache had expired, the first lookup already rebuilt it, and a second
   * rebuild a microsecond later reads the same rows (`[LAG]` 16/12/2026: the
   * icon routes paid two allowlist rebuilds per stale miss).
   */
  const iconDirAllowed = (realDir: string): boolean => {
    const first = iconAllowLookup(false);
    if (first.dirs.has(realDir)) return true;
    return !first.rebuilt && iconAllowedDirs(true).has(realDir);
  };

  /**
   * Chi sta chiedendo, tradotto nella forma che la regola di visibilità legge
   * (`server/lib/project-visibility.ts`). Senza `requestIdentity` — i test che
   * non lo stubbano, e ogni percorso che non passa dal gate — si ricade sul
   * loopback, cioè sulla macchina: è il caso in cui QUESTO filtro non deve
   * cambiare niente rispetto a prima.
   */
  function osservatore(req: Request) {
    const id = ctx.requestIdentity?.(req) ?? null;
    return osservatoreDaDispositivo(ctx.db as never, id?.deviceId ?? null);
  }

  const visibile = (req: Request, p: { orgId?: string | null; ownerPersonId?: string | null; incognito?: boolean }) =>
    vedeProgetto(osservatore(req), visibilitaDi(p));

  return async function projectsRouter(
    req: Request,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<Response | null> {

    // GET /api/projects (list, optional ?archived=, optional ?path= for lookup)
    if (method === "GET" && pathname === "/api/projects") {
      const path = url.searchParams.get("path");
      if (path !== null) {
        const project = projectStore.getByPath(path);
        // Un progetto che non ti riguarda risponde come se non esistesse: la
        // stessa forma del miss. Un 403 direbbe «c'è ma non te lo do», che su
        // una lookup per path è già la risposta che qualcuno cercava.
        if (project && !visibile(req, project)) return json(null);
        return json(project); // null on miss is intentional (200 with body=null)
      }
      const archivedParam = url.searchParams.get("archived");
      const opts: { archived?: boolean } = {};
      if (archivedParam === "true") opts.archived = true;
      else if (archivedParam === "false") opts.archived = false;
      // Il filtro sta QUI e non nel SQL dello store: la regola è una funzione
      // pura provata a parte, e un secondo `WHERE` che prova a dire la stessa
      // cosa in SQL è la copia che diverge.
      const chi = osservatore(req);
      const projects = projectStore.list(opts).filter((p) => vedeProgetto(chi, visibilitaDi(p)));
      return json({ projects });
    }

    // GET /api/projects/icon?path=<abs dir> → serve the project's favicon /
    // web-manifest icon (image only, contained within the dir), o 204 se non ne
    // ha nessuna (vedi più sotto: «non c'è icona» non è un errore). Lets
    // the sidebar + command palette show a real project glyph when one exists
    // instead of a generic folder. MUST stay above the `/api/projects/:id`
    // matcher below so "icon" isn't captured as an :id.
    if (method === "GET" && pathname === "/api/projects/icon") {
      const dir = url.searchParams.get("path");
      if (!isAbsoluteServerPath(dir)) return errorResponse(400, "path required (absolute)");
      let realDir: string;
      try {
        if (!existsSync(dir) || !statSync(dir).isDirectory()) return new Response(null, { status: 404 });
        realDir = realpathSync(dir);
      } catch { return new Response(null, { status: 404 }); }
      // Allowlist gate (SECURITY): only serve icons for directories the server
      // ALREADY references. Without it, the client-supplied `path` lets a caller
      // probe arbitrary directories for existence and read image / manifest /
      // index.html files from anywhere on disk — arbitrary file access &
      // filesystem enumeration on our origin (which drives terminals + agents).
      //
      // Il confine è l'UNIONE delle dir note al server
      // (`services/known-project-dirs.ts`), la STESSA che usano le rotte dei
      // file: `projectStore` da solo è troppo stretto (qui i progetti si aprono
      // al volo e non ci finiscono mai). Fino al 2026-08-07 questa rotta ne
      // teneva una COPIA in linea, ed è divergente com'era prevedibile: la
      // sesta sorgente — i progetti che il server enumera nel workspace, quelli
      // che l'indice della board MOSTRA — esisteva solo di là, quindi
      // `workspace/dashboard` e `workspace/dancerooms` si vedevano nella lista
      // e prendevano 403 sulla favicon.
      //
      // Ricalcolata a ogni richiesta, MAI messa in cache: una cache che decide
      // un DINIEGO cristallizza il diniego, e una cartella appena aperta è già
      // legittima ([[project_project-allowlist-cache-denies]]). Costa due query
      // e un `realpath` per voce, e non sta su un percorso caldo: sia l'icona
      // sia il 204 «non ne ha» portano un `max-age`, quindi la cache HTTP del
      // browser tiene fuori questo endpoint dai cicli caldi. (Il client NON
      // persiste i 'none' su disco — è un'invariante di ProjectFavicon.tsx:
      // sono già bastati quattro bump di chiave.)
      //
      // Corrispondenza ESATTA, non «dentro»: qui si chiede l'icona DI un
      // progetto, non di una sua sottocartella — `isInsideKnownProject`
      // aprirebbe ogni discendente all'enumerazione.
      // Measured 2026-09-03: 1.7-4.1s per icon with fifteen pinned tiles asking
      // at once, because every request rebuilt the whole allowlist. The set
      // is kept for a few seconds, and a MISS rebuilds it before denying:
      // a folder opened a moment ago is allowed on the rebuild, so the cache
      // can only ever confirm, never crystallise a denial.
      if (!iconDirAllowed(realDir)) {
        console.log(`[icon] 403 (not in allowlist): ${realDir}`);
        return new Response(null, { status: 403 });
      }
      const resolved = resolveProjectIcon(realDir);
      // The identity of what is served now (file + mtime + size, or the inline
      // bytes). Observing it also starts watching the folder, so from this
      // request on a change reaches every window as `project:icon`.
      const version = iconWatch.observe(realDir, dir, resolved);
      console.log(`[icon] ${resolved ? (resolved.kind === "file" ? "200 " + resolved.path : `200 inline(${resolved.contentType})`) : "204 no-icon"} ← ${realDir} [ua=${(req.headers.get("user-agent") || "?").slice(0, 60)} ref=${(req.headers.get("referer") || "?").slice(0, 60)} dest=${req.headers.get("sec-fetch-dest") || "?"}]`);
      // 204, non 404: la directory esiste, è nell'allowlist, e la risposta è
      // «non c'è nessuna icona» — che è un esito RIUSCITO della domanda, non una
      // risorsa mancante. Il 404 era la fonte più rumorosa dei 4xx a ogni load
      // (un progetto senza icona = un errore rosso in console per ogni superficie
      // che lo mostra), e non poteva essere zittito dal lato client: il cache
      // dei 'none' su localStorage è VIETATO in ProjectFavicon.tsx — quattro bump
      // di chiave (v1→v4) sono serviti a ripulire 'none' incastrati da guasti
      // transitori, e da allora l'invariante è che su disco finisce solo 'has'.
      // Resta 404 per una directory che non esiste e 403 per una fuori allowlist:
      // là il codice di errore è l'informazione. Il `max-age` evita di rileggere
      // il disco a ogni riapertura della palette.
      //
      // `no-cache` and not `max-age` since the icon follows the folder live:
      // a 204 kept by the browser for two minutes answered «no icon» to a
      // project that had just gained one, and the store then remembered it.
      // The store keeps the answer itself, so this costs no extra request.
      if (!resolved) return new Response(null, { status: 204, headers: { "cache-control": "no-cache" } });
      // The URL the store draws carries `v=<version>`: a changed icon is a NEW
      // URL, so the browser cannot show the old bytes, and the URL of the
      // current version may be kept for good. Any other URL (the first probe,
      // a stale version) is revalidated against the ETag at every use.
      const entityTag = version ? `"${version}"` : null;
      const cacheControl = version && url.searchParams.get("v") === version
        ? "public, max-age=31536000, immutable"
        : "no-cache";
      if (entityTag && req.headers.get("if-none-match") === entityTag) {
        return new Response(null, { status: 304, headers: { etag: entityTag, "cache-control": cacheControl } });
      }
      // Project icons are arbitrary content from the project dir served on
      // OUR origin. An SVG favicon (file OR inline data: URI) can carry
      // <script>/<foreignObject> that executes if the icon URL is opened as a
      // top-level document — a same-origin stored-XSS vector (this origin
      // drives terminals/agents). Lock every icon response down so it can
      // never run as script: sandboxed CSP (no allow-scripts) neutralises SVG
      // scripts, nosniff blocks MIME confusion, inline disposition prevents
      // the browser from treating it as a navigable document with privileges.
      // <img>-loaded favicons (the only real use) are unaffected.
      const iconHeaders = (ct: string) => ({
        "content-type": ct,
        "cache-control": cacheControl,
        ...(entityTag ? { etag: entityTag } : {}),
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "x-content-type-options": "nosniff",
        "content-disposition": 'inline; filename="icon"',
      });
      // Inline icons (index.html data: URI favicons) carry their own bytes —
      // size-capped and content-type-allowlisted by the resolver.
      if (resolved.kind === "inline") {
        return new Response(Buffer.from(resolved.bytes), { headers: iconHeaders(resolved.contentType) });
      }
      // Containment: a resolved icon FILE must live inside the project dir.
      let realIcon: string;
      try { realIcon = realpathSync(resolved.path); } catch { return new Response(null, { status: 404 }); }
      if (realIcon === realDir || !isInsideDir(realIcon, realDir)) return new Response(null, { status: 403 });
      const ct = ICON_CONTENT_TYPE[extname(realIcon).toLowerCase()];
      if (!ct) return new Response(null, { status: 404 });
      try {
        return new Response(readFileSync(realIcon), { headers: iconHeaders(ct) });
      } catch { return new Response(null, { status: 404 }); }
    }

    // POST /api/projects/icon-versions { paths } → { versions: { [path]: version | null } }
    //
    // The cheap revalidation: ONE request tells a window the current icon
    // version of every project it draws, instead of one probe per project. The
    // store sends it for the answers it took from its cache (nothing asked the
    // server about them in this page), on every reconnect (a restart lost the
    // watches, and pushes may have been missed while the socket was down) and
    // when the window comes back to the front. Same gate as the GET above:
    // a path outside the known projects is left out of the answer, and a
    // folder that no longer exists answers null, like the GET's 404. Each
    // allowed path is observed, so the watch set is rebuilt by this call too.
    if (method === "POST" && pathname === "/api/projects/icon-versions") {
      let body: { paths?: unknown };
      try { body = await readJSON(req); } catch { return errorResponse(400, "invalid JSON"); }
      if (!Array.isArray(body?.paths)) return errorResponse(400, "paths required (array)");
      const paths = [...new Set(body.paths.filter((p): p is string => isAbsoluteServerPath(p)))]
        .slice(0, ICON_VERSIONS_MAX_PATHS);
      const versions: Record<string, string | null> = {};
      // A miss rebuilds the allowlist ONCE per request: forty folders it does
      // not know must not cost forty rebuilds, at every reconnect and focus.
      // A stale cache rebuilt by the first lookup counts as that one rebuild.
      let rebuilt: Set<string> | null = null;
      const allowed = (realDir: string) => {
        const first = iconAllowLookup(false);
        if (first.rebuilt) rebuilt = first.dirs;
        return first.dirs.has(realDir) || (rebuilt ??= iconAllowedDirs(true)).has(realDir);
      };
      for (const p of paths) {
        let realDir: string;
        try {
          if (!existsSync(p) || !statSync(p).isDirectory()) { versions[p] = null; continue; }
          realDir = realpathSync(p);
        } catch { versions[p] = null; continue; }
        if (!allowed(realDir)) continue;
        versions[p] = iconWatch.observe(realDir, p, resolveProjectIcon(realDir));
      }
      return json({ versions });
    }

    // GET /api/projects/resolve-open?path=<abs> → la tab da aprire per un path
    // consegnato dal sistema operativo («Apri con Topics»), o null.
    //
    // Sta qui perché la domanda è «di che progetto fa parte questo path»: la
    // regola è pura (`shared/os-open-path.ts`), la sonda del disco è in
    // `server/lib/os-open-path.ts`, e questa riga è solo la porta.
    //
    // Niente allowlist, e non è una svista: il senso della funzione è aprire
    // una cartella che l'app NON conosce ancora, quindi un elenco di path
    // ammessi la spegnerebbe. Quello che esce di qui è solo il verdetto sul
    // path che il chiamante ha già scritto (esiste? è cartella? qual è la
    // radice), mai un contenuto: il confine sui contenuti resta dov'era.
    // MUST stay above the `/api/projects/:id` matcher.
    if (method === "GET" && pathname === "/api/projects/resolve-open") {
      const raw = url.searchParams.get("path");
      if (!raw) return errorResponse(400, "path required");
      const chi = osservatore(req);
      const target = resolveOsOpenPath(
        raw,
        fsProbe(() =>
          projectStore
            .list({ archived: false })
            .filter((p) => vedeProgetto(chi, visibilitaDi(p)))
            .map((p) => p.path)
            .filter((p): p is string => typeof p === "string" && p.length > 0),
        ),
      );
      return json({ target });
    }

    // GET /api/projects/quota-limit?path=<abs>: the project's own 24h quota
    // limit (project quota, USAGE-32). `null` = no limit; a project
    // that was never configured reads the default.
    if (method === "GET" && pathname === "/api/projects/quota-limit") {
      const raw = url.searchParams.get("path");
      if (!raw) return errorResponse(400, "path required");
      return json(limitAnswer(db, projectIdOfFolder(db, raw)));
    }

    // POST /api/projects/quota-limit {path, limit}: writes the choice from the
    // project's menu. `limit: null` clears it.
    if (method === "POST" && pathname === "/api/projects/quota-limit") {
      const body = await readJSON(req);
      if (!body || typeof body.path !== "string" || !body.path) return errorResponse(400, "path required");
      const limit = body.limit;
      if (body.unit !== undefined && !isLimitUnit(body.unit)) return errorResponse(400, "unit must be pct, points or currency");
      const projectId = projectIdOfFolder(db, body.path);
      const unit: LimitUnit = isLimitUnit(body.unit) ? body.unit : readProjectLimitSetting(db, projectId).unit;
      if (!QUOTA_LIMIT_CHOICES[unit].includes(limit as number | null)) {
        return errorResponse(400, `limit must be one of ${QUOTA_LIMIT_CHOICES[unit].join(", ")}`);
      }
      if (setProjectLimit(db, projectId, limit as number | null, unit).measureChanged) forgetSharedProjectQuota(db);
      // A raised or removed limit closes an open pause now, not at the next sweep.
      const points = await currentPoints24h(db, projectId);
      const t = reconcilePause(db, projectId, points ?? 0);
      if (t !== null) broadcastQuotaState(ctx, projectId, points);
      if (t === "closed") fireProjectResumed(projectId);
      return json(limitAnswer(db, projectId));
    }

    // GET /api/projects/:id/quota/pause: the pause state of one project, for a
    // window that opens after the frame went by.
    {
      const params = matchRoute(pathname, "/api/projects/:id/quota/pause");
      if (params && method === "GET") {
        const info = projectPauseInfo(db, params.id, shownPoints24h(db, params.id));
        return json({ projectId: params.id, paused: info.paused, reason: info.reason, limit: info.limit, points24h: info.points24h, measureUnit: info.measureUnit });
      }
    }

    // POST /api/projects/:id/quota/continue: "Continua" unblocks the whole
    // project, in every window, for CONTINUE_GRACE_PCT more points. `:id` is
    // the quota project id (the one `tasks.project_id` carries).
    {
      const params = matchRoute(pathname, "/api/projects/:id/quota/continue");
      if (params && method === "POST") {
        const points = await currentPoints24h(db, params.id);
        // Another part: one more of the project's own limit.
        continueProject(db, params.id, points, projectPauseInfo(db, params.id, points).limit);
        broadcastQuotaState(ctx, params.id, points);
        fireProjectResumed(params.id);
        return json({ paused: false });
      }
    }

    // POST /api/projects/:id/quota/extend {pct}: "Allunga" writes the project's
    // new limit as a share of one account's week and reopens it in every window.
    {
      const params = matchRoute(pathname, "/api/projects/:id/quota/extend");
      if (params && method === "POST") {
        const body = await readJSON(req);
        // No number (a lock-screen tap): one step longer than the part it had.
        const before = readProjectLimitSetting(db, params.id);
        const pct = typeof body?.pct === "number" ? body.pct : Math.min(100, (before.unit === "pct" && before.value ? before.value : 10) + 10);
        if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return errorResponse(400, "pct must be a number from 1 to 100");
        if (setProjectLimit(db, params.id, Math.round(pct), "pct").measureChanged) forgetSharedProjectQuota(db);
        const points = await currentPoints24h(db, params.id);
        const t = reconcilePause(db, params.id, points ?? 0);
        broadcastQuotaState(ctx, params.id, points);
        if (t === "closed") fireProjectResumed(params.id);
        return json({ paused: projectPauseInfo(db, params.id, points).paused, ...limitAnswer(db, params.id) });
      }
    }

    // POST /api/projects/:id/quota/hold: "Pausa fino a domani" holds the
    // project until local midnight whatever its points.
    {
      const params = matchRoute(pathname, "/api/projects/:id/quota/hold");
      if (params && method === "POST") {
        pauseUntilTomorrow(db, params.id);
        broadcastQuotaState(ctx, params.id, await currentPoints24h(db, params.id));
        return json({ paused: true });
      }
    }

    // POST /api/projects
    if (method === "POST" && pathname === "/api/projects") {
      const body = await readJSON(req);
      if (!body) return errorResponse(400, "body required");

      const name = stripCtrl(body.name);
      if (!name) return errorResponse(400, "name required");
      if (name.length > NAME_MAX) return errorResponse(400, `name too long (max ${NAME_MAX})`);

      const path = stripCtrl(body.path);
      if (!path) return errorResponse(400, "path required");
      if (!isAbsoluteServerPath(path)) return errorResponse(400, "path must be absolute");
      if (!existsSync(path)) return errorResponse(400, `path does not exist: ${path}`);
      if (!statSync(path).isDirectory()) return errorResponse(400, `path is not a directory: ${path}`);
      // Registering a project ADDS a root to the allowlist every path-taking
      // route trusts (source 1 of `services/known-project-dirs.ts`), so a
      // paired device could register `~/.ssh` here and read it back from
      // `/api/files/content` on the next call. Loopback and agents pass.
      if (clientProjectPathRefused(req, path, ctx)) {
        return errorResponse(400, CLIENT_PROJECT_PATH_ERROR);
      }

      // A worktree (or a symlink alias of the repo) is never a project of its
      // own: answer with the project that already owns the repository instead of
      // opening a second board for it. Idempotent, so a client that "adds" the
      // folder it is working in simply gets the project it belongs to.
      {
        const owner = canonicalProjectFor(path, projectStore.list(), {
          worktreeOwner: (abs) => ctx.worktreeStore.getByAbsPath(abs)?.projectId ?? null,
          worktreeRoot: worktreeRootDir(),
        });
        if (owner && owner.path !== path && visibile(req, owner)) return json(owner, 200);
      }

      let slug = stripCtrl(body.slug);
      if (!slug) slug = projectStore.slugify(name);
      if (!SLUG_REGEX.test(slug)) {
        return errorResponse(400, `invalid slug (must match ${SLUG_REGEX})`);
      }

      const color = body.color != null ? stripCtrl(body.color) : null;
      if (color !== null && !COLOR_REGEX.test(color)) {
        return errorResponse(400, "color must be #RRGGBB");
      }
      const icon = body.icon != null ? stripCtrl(body.icon) : null;
      if (icon !== null && icon.length > ICON_MAX) {
        return errorResponse(400, `icon too long (max ${ICON_MAX})`);
      }
      { const looser = await worldRefusal(req, ctx.db as never, { addProjects: [{ path, permission_policy: null }] }, "registering a project that loosens its chats' permissions"); if (looser) return looser; }
      try {
        // Il progetto nasce nell'organizzazione dell'installazione e intestato a
        // chi lo sta creando (migration 092). Non è una scelta dell'utente: se
        // lo fosse, il primo progetto creato prima che qualcuno ci pensasse
        // resterebbe fuori dall'org per sempre. Chi non vuole condividerlo lo
        // marca incognito DOPO, che è una leva reversibile.
        const project = projectStore.create({
          name, slug, path, color, icon,
          orgId: installationOrgId(ctx.db as never),
          ownerPersonId: actingPersonId(ctx.db as never, ctx.requestIdentity?.(req)?.deviceId ?? null),
        });
        emit("project:new", project);
        return json(project, 201);
      } catch (err: any) {
        if (err instanceof SlugConflictError) {
          return errorResponse(409, `slug already in use: ${err.slug}`);
        }
        throw err;
      }
    }

    // GET|PUT /api/projects/:id/session-defaults: the project's override of the
    // default session profile, with the global layer and the two resolved. A
    // PUT field set to null follows the global layer again.
    {
      const params = matchRoute(pathname, "/api/projects/:id/session-defaults");
      if (params && (method === "GET" || method === "PUT")) {
        const project = projectStore.get(params.id);
        if (!project || !visibile(req, project)) return errorResponse(404, "Project not found");
        if (method === "PUT") {
          const parsed = parseSessionDefaultsPatch(await readJSON(req), new Set(listProviders().map((p) => p.name)));
          if (!parsed.ok) return errorResponse(400, parsed.error);
          writeProjectSessionDefaults(db, params.id, parsed.patch);
        }
        return json(sessionDefaultsView(projectSessionDefaults(db, params.id)));
      }
    }

    // /api/projects/:id sub-tree
    {
      const idParams = matchRoute(pathname, "/api/projects/:id");
      if (idParams) {
        // Un progetto che non vedi non esiste, per QUALUNQUE verbo. Il controllo
        // sta prima del dispatch e non dentro i singoli rami perché un ramo
        // dimenticato qui non è una lettura di troppo: è una PATCH o una DELETE
        // su una risorsa di qualcun altro.
        {
          const esistente = projectStore.get(idParams.id);
          if (esistente && !visibile(req, esistente)) return errorResponse(404, "Project not found");
        }
        if (method === "GET") {
          const project = projectStore.get(idParams.id);
          if (!project) return errorResponse(404, "Project not found");
          return json(project);
        }
        if (method === "PATCH") {
          const body = await readJSON(req);
          if (!body) return errorResponse(400, "body required");
          const patch: { name?: string; color?: string | null; icon?: string | null; incognito?: boolean; orgId?: string | null; publishMode?: PublishMode; channelChats?: string[]; permissionPolicy?: PermissionPolicy | null; permissionRules?: string | null } = {};
          // The single channel is gone: a window from before the list would save into nothing and look done.
          if (body.channelChat !== undefined) return errorResponse(409, "A project holds a list of channels now. Reload Topics to change them.");
          if (body.channelChats !== undefined) {
            if (!Array.isArray(body.channelChats) || !body.channelChats.every((chat: unknown) => typeof chat === "string" && /^[\w.:@-]{1,64}$/.test(chat))) {
              return errorResponse(400, "channelChats must be a list of chat ids");
            }
            patch.channelChats = body.channelChats;
          }
          if (body.publishMode !== undefined) {
            if (body.publishMode !== "github" && body.publishMode !== "publish-script" && body.publishMode !== "none") {
              return errorResponse(400, "publishMode must be github, publish-script or none");
            }
            patch.publishMode = body.publishMode;
          }
          // The reviewer's rules and the default belong to the person: an agent must not rewrite its own judge.
          if ((body.permissionPolicy !== undefined || body.permissionRules !== undefined) && !(await isVerifiedPerson(req, ctx.db))) {
            return json(personOnlyBody("changing the permission policy of a project"), 403);
          }
          if (body.permissionPolicy !== undefined) {
            if (body.permissionPolicy !== null && !isPermissionPolicy(body.permissionPolicy)) {
              return errorResponse(400, "permissionPolicy must be null, review, ask, auto-apply or yolo");
            }
            patch.permissionPolicy = body.permissionPolicy;
          }
          if (body.permissionRules !== undefined) {
            if (body.permissionRules !== null && typeof body.permissionRules !== "string") return errorResponse(400, "permissionRules must be text or null");
            const rules = typeof body.permissionRules === "string" ? body.permissionRules.trim() : "";
            if (rules.length > MAX_PERMISSION_RULES_CHARS) return errorResponse(400, `permissionRules too long (max ${MAX_PERMISSION_RULES_CHARS})`);
            patch.permissionRules = rules || null;
          }
          // L'interruttore incognito. Booleano stretto: un `"true"` di stringa o
          // un `1` NON valgono, perché un cast permissivo su una leva di
          // visibilità trasforma ogni errore di battitura del client in una
          // condivisione.
          if (body.incognito !== undefined) {
            if (typeof body.incognito !== "boolean") return errorResponse(400, "incognito must be a boolean");
            patch.incognito = body.incognito;
          }
          if (body.name !== undefined) {
            const v = stripCtrl(body.name);
            if (!v) return errorResponse(400, "name cannot be empty");
            if (v.length > NAME_MAX) return errorResponse(400, `name too long (max ${NAME_MAX})`);
            patch.name = v;
          }
          if (body.color !== undefined) {
            if (body.color === null) patch.color = null;
            else {
              const v = stripCtrl(body.color);
              if (v === null || !COLOR_REGEX.test(v)) {
                return errorResponse(400, "color must be #RRGGBB or null");
              }
              patch.color = v;
            }
          }
          if (body.icon !== undefined) {
            if (body.icon === null) patch.icon = null;
            else {
              const v = stripCtrl(body.icon);
              if (v === null || v.length === 0) {
                return errorResponse(400, "icon cannot be empty (use null to clear)");
              }
              if (v.length > ICON_MAX) {
                return errorResponse(400, `icon too long (max ${ICON_MAX})`);
              }
              patch.icon = v;
            }
          }
          // Moving a project into/out of org visibility — a sharing decision,
          // not a cosmetic one, so it is scoped to `null` (personal again) or
          // the ONE installation org this server knows about: there is no
          // second org to accidentally hand the project to. Only the owner
          // decides, same as `incognito` — a guest never reaches this route
          // (`isGuestAllowedPath` does not list `/api/projects`), but a
          // second member of the org should not be able to hand a colleague's
          // project to the org either.
          if (body.orgId !== undefined) {
            if (body.orgId !== null && body.orgId !== installationOrgId(ctx.db as never)) {
              return errorResponse(400, "unknown orgId");
            }
            const actingId = actingPersonId(ctx.db as never, ctx.requestIdentity?.(req)?.deviceId ?? null);
            const currentProject = projectStore.get(idParams.id);
            if (!currentProject) return errorResponse(404, "Project not found");
            // AN UNKNOWN OWNER IS NOT AN ABSENT RULE.
            //
            // This read `if (owner && owner !== acting)`, so a project whose
            // `ownerPersonId` is NULL skipped the check entirely and ANY member
            // could hand it to the org. Those are exactly the projects created
            // before migration 092, which never recorded an owner - that is,
            // precisely the ones this lever exists to move. The permissive
            // branch was therefore not an edge case, it was the main case.
            //
            // Doubt refuses. We cannot prove the caller owns a project whose
            // owner nobody wrote down, and org visibility is a sharing
            // decision: it is not a lever to pull on a guess. Claiming an
            // ownerless project for whoever moves it first is a plausible
            // answer and a PRODUCT decision, not one to smuggle in behind an
            // `&&` - so it is refused here, in its own words, and asked
            // elsewhere.
            if (!currentProject.ownerPersonId) {
              return errorResponse(403, "this project has no recorded owner, so org visibility cannot be changed");
            }
            if (currentProject.ownerPersonId !== actingId) {
              return errorResponse(403, "only the owner can change org visibility");
            }
            patch.orgId = body.orgId;
          }
          // Accorpa / separa: where the project sits in a family and whether it
          // shares the parent's board. Cards never move (only `projects` changes),
          // so this is safe to flip back and forth.
          let familyChange: { parentId?: string | null; mergeMode?: MergeMode } | null = null;
          if (body.parentId !== undefined || body.mergeMode !== undefined) {
            familyChange = {};
            if (body.parentId !== undefined) {
              if (body.parentId !== null && typeof body.parentId !== "string") return errorResponse(400, "parentId must be a project id or null");
              if (typeof body.parentId === "string") {
                const wanted = projectStore.get(body.parentId);
                if (!wanted || !visibile(req, wanted)) return errorResponse(404, "Parent project not found");
              }
              familyChange.parentId = body.parentId;
            }
            if (body.mergeMode !== undefined) {
              if (!isMergeMode(body.mergeMode)) return errorResponse(400, "mergeMode must be accorpa or separa");
              familyChange.mergeMode = body.mergeMode;
            }
            if (!projectStore.get(idParams.id)) return errorResponse(404, "Project not found");
            try { projectStore.setFamily(idParams.id, familyChange); }
            catch (err) {
              if (err instanceof ParentRefusedError) return errorResponse(409, `cannot change the family: ${err.reason}`);
              throw err;
            }
          }
          const project = Object.keys(patch).length || !familyChange
            ? projectStore.update(idParams.id, patch)
            : projectStore.get(idParams.id);
          if (!project) return errorResponse(404, "Project not found");
          emit("project:updated", project);
          return json(project);
        }
        if (method === "DELETE") {
          { const looser = await worldRefusal(req, ctx.db as never, { dropProjectId: idParams.id }, "deleting a project that tightens its chats' permissions"); if (looser) return looser; }
          try {
            // Capture the path before deletion so we can release the project's
            // git watcher (3 fs.watch handles opened lazily by GET /api/git/status).
            // Without this they leak for the life of the server process — mirrors
            // the unwatchGitDir call on worktree deletion.
            const doomed = projectStore.get(idParams.id);
            const ok = projectStore.delete(idParams.id);
            if (!ok) return errorResponse(404, "Project not found");
            if (doomed) { unwatchGitDir(doomed.path); unwatchProjectFiles(doomed.path); unpinProjectFromUiState(db, broadcastToAll, doomed.path); }
            // L'unico che resta su `broadcastToAll`: porta il solo id, cioè è già
            // la forma ridotta che le altre tre assumono per chi non vede. E la
            // riga non c'è più: non ci sarebbe niente da valutare.
            broadcastToAll({ type: "project:deleted", project: { id: idParams.id }, payload_version: 1 });
            return json({ ok: true });
          } catch (err: any) {
            if (err instanceof ProjectInUseError) {
              return errorResponse(
                409,
                `Project has ${err.worktreeCount} worktree(s). Delete them first.`,
              );
            }
            throw err;
          }
        }
      }
    }

    // POST /api/projects/:id/archive
    {
      const params = matchRoute(pathname, "/api/projects/:id/archive");
      if (params && method === "POST") {
        const prima = projectStore.get(params.id);
        if (prima && !visibile(req, prima)) return errorResponse(404, "Project not found");
        { const looser = await worldRefusal(req, ctx.db as never, { dropProjectId: params.id }, "archiving a project that tightens its chats' permissions"); if (looser) return looser; }
        const project = projectStore.archive(params.id);
        if (!project) return errorResponse(404, "Project not found");
        // An archived project must leave the sidebar: its pin would keep the row alive.
        unpinProjectFromUiState(db, broadcastToAll, project.path);
        emit("project:archived", project);
        return json(project);
      }
    }

    // POST /api/projects/:id/restore
    {
      const params = matchRoute(pathname, "/api/projects/:id/restore");
      if (params && method === "POST") {
        const prima = projectStore.get(params.id);
        if (prima && !visibile(req, prima)) return errorResponse(404, "Project not found");
        if (prima) { const looser = await worldRefusal(req, ctx.db as never, { addProjects: [{ path: prima.path, permission_policy: prima.permissionPolicy ?? null }] }, "restoring a project that loosens its chats' permissions"); if (looser) return looser; }
        const project = projectStore.restore(params.id);
        if (!project) return errorResponse(404, "Project not found");
        emit("project:updated", project);
        return json(project);
      }
    }

    return null;
  };
}
