import type { AppContext, RouteHandler } from "../types";
import type { BrowserService } from "../browser-service";
import {
  handleBrowserOpen,
  handleBrowserObserve,
  handleBrowserAct,
  handleBrowserExtract,
  handleBrowserGetText,
  handleBrowserEval,
  handleBrowserReadScreen,
  handleBrowserSaveState,
  handleBrowserLoadState,
  handleBrowserScreenshot,
  handleBrowserPoint,
  clearBrowserCaches,
} from "../browser-tools-handler";
import { resetMoondreamCounter } from "../../runtime/lib/moondream-client";
import { probeFraming } from "../browser-framing";
import { isPortListening, loopbackPortOf } from "../lib/loopback-probe";
import type { BrowserActAction } from "../browser-tools";
import { browserEngineRegistry, chromiumEngineInfo } from "../browser-engine-registry";
import { findTaskTabOwner } from "../services/task-tab-persist";
import { collectBrowserContextIds } from "../browser-store-keep-list";
import { dispatchBrowserToolCallByContext } from "../browser-tool-dispatcher";
import { hasDomResourceToken, routedResourceUrl } from "../lib/dom-resource-rewrite";
import type { DomHostRegistry } from "../lib/native-dom-host";
import { inputPayloadSchema } from "../../shared/browser-ws-messages";
import { getRrwebRecorderSource } from "../lib/rrweb-recorder";
import { logNavError } from "../browser-nav-error-log";

export function createBrowserRouter(
  ctx: AppContext,
  browserService: BrowserService,
  /** How many live /ws/browser/:id streaming viewers a context has. Injected
   *  from server.ts (owns the browserWsClients registry). Drives cross-device
   *  auto-share: a Tauri pane rendering natively holds NO streaming WS, so this
   *  count IS the number of OTHER devices watching the shared session. */
  getViewerCount: (contextId: string) => number = () => 0,
  /** The Mac's native panes hosting a context's DOM mirror (native-dom-host.ts).
   *  On a hosted context the REST paths a viewer uses go to the pane: here, as
   *  on the socket, every browserService call would create a Chromium context. */
  nativeHosts?: Pick<DomHostRegistry, "isHosting" | "page" | "command">,
  framingProbe: typeof probeFraming = probeFraming,
): RouteHandler {
  const { readJSON, json, errorResponse, matchRoute } = ctx;

  return async function browserRouter(req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {

    // --- Browser status ---
    if (method === "GET" && pathname === "/api/browser/status") {
      const contexts = browserService.listContexts();
      return json({
        running: browserService.isLaunched(),
        contexts: contexts.length,
        details: contexts,
      });
    }

    // --- The rrweb recorder a native pane injects to host its DOM mirror (native-dom-host.ts) ---
    // Served instead of bundled: the same file the server injects into Chromium,
    // at the version of the Replayer this server hands to the viewers.
    if (method === "GET" && pathname === "/api/browser/recorder.js") {
      return new Response(getRrwebRecorderSource(), {
        headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, max-age=3600" },
      });
    }

    // --- A resource of a DOM mirror the viewer cannot reach (dom-resource-rewrite.ts) ---
    if (method === "GET" && pathname === "/api/browser/resource") {
      const id = url.searchParams.get("ctx");
      const target = url.searchParams.get("u");
      if (!id || !target || !routedResourceUrl(id, target)) return errorResponse(400, "ctx and an unreachable http(s) u required");
      if (!hasDomResourceToken(id, url.searchParams.get("token"))) return errorResponse(404, "resource not found");
      try {
        if (nativeHosts?.isHosting(id)) {
          // No Chromium context by design: this server runs on the Mac, so it
          // reaches what the Mac's pane reaches. A loopback dev server on a
          // self-signed certificate (this one is) was accepted by the pane, so
          // the relay accepts it too, and only on loopback.
          const pageUrl = nativeHosts.page(id)?.url ?? "";
          const upstream = await fetch(target, {
            headers: pageUrl.startsWith("http") ? { referer: pageUrl } : {},
            signal: AbortSignal.timeout(15_000),
            ...(loopbackPortOf(target) !== null ? { tls: { rejectUnauthorized: false } } : {}),
          });
          return new Response(upstream.body, {
            status: upstream.status,
            headers: {
              "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream",
              "Cache-Control": "private, max-age=300",
            },
          });
        }
        const res = await browserService.fetchResource(id, target);
        if (!res) return errorResponse(404, "browser context not open");
        return new Response(res.body as unknown as BodyInit, {
          status: res.status,
          headers: { "Content-Type": res.contentType, "Cache-Control": "private, max-age=300" },
        });
      } catch (err) {
        return errorResponse(502, `resource fetch failed: ${(err as Error)?.message ?? err}`);
      }
    }

    // --- List browser contexts ---
    if (method === "GET" && pathname === "/api/browsers") {
      return json(browserService.listContexts());
    }

    // --- Engine capability (engine switch, task 54601eeb) ---
    // Tells the web pane whether to show the Native↔Chromium toggle, which real
    // Chromium backs it, and how many of the user's extensions load (badge).
    // Riporta `available:false` quando non c'è nessun Chromium installato: il
    // client tiene nascosto il bottone e la pane resta sul motore nativo.
    if (method === "GET" && pathname === "/api/browsers/engines") {
      return json(chromiumEngineInfo());
    }

    // --- Framing probe (T2): can this URL be rendered as a native <iframe>? ---
    // The web pane uses this to pick iframe (framable) vs the headless stream.
    // Reads the target's X-Frame-Options / CSP frame-ancestors server-side
    // (no CORS), cached per-URL. Errors/timeouts → framable:false (stream).
    if (pathname === "/api/browsers/framable") {
      if (method !== "POST") return errorResponse(405, "POST required");
      const contentType = req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        return errorResponse(415, "application/json required");
      }
      const body = await readJSON(req);
      if (typeof body?.url !== "string" || !body.url) return errorResponse(400, "url required");
      const framable = await framingProbe(body.url);
      return json({ framable });
    }

    // --- «Su questa porta locale c'è ancora qualcuno?» ---
    // Le schede sono persistite con la loro URL e moltissime puntano
    // all'ANTEPRIMA di un task: un server effimero che muore con la sessione
    // dell'agente mentre la URL resta salvata. Con questa risposta la pane può
    // NON caricare affatto e dire cosa manca, invece di sparare una richiesta
    // destinata a fallire e mostrare la pagina d'errore di WebKit.
    // Solo loopback (vedi loopback-probe.ts): un host qualunque farebbe di
    // questa rotta un port scanner comandabile da fuori.
    if (method === "GET" && pathname === "/api/browsers/port-listening") {
      const target = url.searchParams.get("url");
      if (!target) return errorResponse(400, "url required");
      const port = loopbackPortOf(target);
      if (port === null) return errorResponse(400, "not a loopback url");
      return json({ port, listening: await isPortListening(port) });
    }

    // --- A native pane's nav error, so it reaches the server log ---
    // WKWebView's failures (TLS, DNS, connection refused: navErrorMessage.ts)
    // happen on the Mac. Without this they never crossed back, and a strip the
    // user saw could not be diagnosed from the log afterwards (task 590a3979).
    if (method === "POST" && pathname === "/api/browsers/nav-error-log") {
      const body = await readJSON(req);
      if (typeof body?.paneId !== "string" || !body.paneId) return errorResponse(400, "paneId required");
      if (typeof body?.host !== "string" || !body.host) return errorResponse(400, "host required");
      if (typeof body?.code !== "number") return errorResponse(400, "code required");
      logNavError({
        paneId: body.paneId,
        host: body.host,
        code: body.code,
        description: typeof body.description === "string" ? body.description : "",
        at: typeof body.at === "number" ? body.at : Date.now(),
      });
      return json({ ok: true });
    }

    // --- Chi NON si può reapare ---
    // La lista dei contextId ancora rivendicati da qualcosa, per il reaper
    // degli store nativi (`browser_reap_data_stores`). Sta sul server perché
    // `ui_state` ha TUTTE le righe — il layout di ogni progetto, le tab
    // consegnate dai task, anche quelle di un device spento — mentre un client
    // in esecuzione conosce bene solo la sua finestra. Vedi
    // browser-store-keep-list.ts per il perché il taglio è grossolano.
    // Must stay above GET /api/browsers/:id, which would otherwise capture it
    // with id="data-store-keep-list" and answer 404 (the reaper then never ran).
    //
    // Only a client that knows the two cleanup levels gets the list: it asks
    // with `?levels=2`. A desktop shell up to 2.3.23 ships its own client,
    // which reads no setting and removes whole stores as soon as this answers
    // 200, and with a daemon already on :3333 it talks to this server. Without
    // the parameter the request goes on to GET /api/browsers/:id below and gets
    // the same 404 it has had since 12/08, on which that client removes nothing.
    if (method === "GET" && pathname === "/api/browsers/data-store-keep-list" && url.searchParams.get("levels") === "2") {
      const rows = ctx.db
        .query("SELECT value FROM ui_state")
        .all() as Array<{ value: string }>;
      return json({ contextIds: collectBrowserContextIds(rows.map((r) => r.value)) });
    }

    // --- Viewer count (cross-device auto-share) ---
    // Number of live streaming viewers of this context. A Tauri pane rendering
    // its private native WKWebView opens NO streaming WS, so this equals the
    // number of OTHER devices (phone PWA / web) watching the shared session:
    // the signal that flips an 'auto' pane to shared (sync) and, once it drops
    // back to the pane's own connection, returns it to the fast native render.
    const viewersMatch = matchRoute(pathname, "/api/browsers/:id/viewers");
    if (method === "GET" && viewersMatch) {
      return json({ count: getViewerCount(viewersMatch.id) });
    }

    // --- «Dimentica questo sito», sulla pane CONDIVISA ---
    //
    // Il gemello del comando nativo (`browser_site_data_records` /
    // `browser_forget_site` sul WKWebsiteDataStore di Tauri), per la pane che
    // gira sul browser del server. Stesso patto, ed è il patto a essere il
    // punto: si ELENCA prima, e si cancella ESATTAMENTE quello che il dialogo
    // ha mostrato. Per questo la POST prende i NOMI e non l'host: fra il «cosa
    // cancello» letto e il «cancella» premuto non si infila un'altra regola.
    //
    // La cache HTTP non è in ballo, né qui né nella risposta: nel condiviso è
    // del browser headless intero, non del sito, e prometterla sarebbe falso.
    const siteDataMatch = matchRoute(pathname, "/api/browsers/:id/site-data");
    if (method === "GET" && siteDataMatch) {
      return json(await browserService.siteDataRecords(siteDataMatch.id));
    }

    const forgetSiteMatch = matchRoute(pathname, "/api/browsers/:id/forget-site");
    if (method === "POST" && forgetSiteMatch) {
      const body = await readJSON(req);
      const raw = (body as { displayNames?: unknown } | null)?.displayNames;
      if (!Array.isArray(raw)) return errorResponse(400, "displayNames required");
      const displayNames = raw.filter((n): n is string => typeof n === "string" && n.trim() !== "");
      const result = await browserService.forgetSite(forgetSiteMatch.id, displayNames);
      if (result.error) return errorResponse(500, `could not remove the site data: ${result.error}`);
      return json(result);
    }

    // --- «Questa tab aveva un login salvato? allora rimettilo» ---
    //
    // Metà finale del "login auto": l'agente che consegna una pagina protetta ci
    // entra una volta e chiama `browser_save_state`; il server lega quell'handle
    // alla TAB del task (`task-tab-persist`). Quando la tab viene montata — nel
    // drawer o promossa nel workspace del progetto — la pane batte qui una volta
    // e il server reinietta cookie + localStorage: il reviewer atterra dentro
    // invece di trovare il muro del login.
    //
    // L'handle NON arriva dal client: lo rilegge il server dal record della tab.
    // Accettarlo dal body vorrebbe dire lasciar iniettare a chiunque una
    // qualsiasi sessione salvata dentro un qualsiasi contesto.
    //
    // Uscita anticipata quando non c'è niente da fare (contextId non di un task,
    // o tab senza handle): così un mount qualunque non sveglia il dispatcher né
    // accende l'overlay «agente al volante» per nulla. Il dispatcher, invece, è
    // proprio il motivo per cui non si chiama `handleBrowserLoadState` a mano:
    // instrada anche la pane NATIVA di Tauri, dove Playwright non arriva.
    const loginApplyMatch = matchRoute(pathname, "/api/browsers/:id/login-state/apply");
    if (method === "POST" && loginApplyMatch) {
      const id = loginApplyMatch.id;
      if (!id.startsWith("task-")) return json({ applied: false, handle: null });
      const owner = findTaskTabOwner(ctx.db, id);
      const handle = owner?.tab.loginHandle ?? null;
      if (!handle) return json({ applied: false, handle: null });
      try {
        const result = await dispatchBrowserToolCallByContext(
          "browser_load_state",
          { handle },
          id,
          browserService,
        ) as { error?: string };
        if (result?.error) return json({ applied: false, handle, error: result.error });
        return json({ applied: true, handle });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /login-state/apply failed:`, msg);
        return json({ applied: false, handle, error: msg });
      }
    }

    // --- Get context info ---
    const getMatch = matchRoute(pathname, "/api/browsers/:id");
    if (method === "GET" && getMatch && !pathname.includes("/snapshot") && !pathname.includes("/console") && !pathname.includes("/interact")) {
      if (nativeHosts?.isHosting(getMatch.id)) {
        // The Mac's page. Not known yet (the pane declared a moment ago) is
        // answered as busy, never as 404: a viewer reads 404 as "nothing here"
        // and seeds its own stored url, which would move the Mac's page.
        const page = nativeHosts.page(getMatch.id);
        return page ? json(page) : errorResponse(409, "host page not known yet", { log: false });
      }
      const info = browserService.getUrl(getMatch.id);
      // A probe, not a fault: `contextHasPage` and the fallback poll ask on
      // purpose, so "not there yet" is the answer, not something to log.
      if (!info) return errorResponse(404, "Browser context not found", { log: false });
      return json(info);
    }

    // --- Navigate ---
    const navMatch = matchRoute(pathname, "/api/browsers/:id/navigate");
    if (method === "POST" && navMatch) {
      const body = await readJSON(req);
      if (!body?.url) return errorResponse(400, "url required");
      try {
        const result = await browserService.navigate(navMatch.id, body.url);
        return json(result);
      } catch (err: any) {
        return errorResponse(500, `Navigate failed: ${err.message}`);
      }
    }

    // --- Phase 30 BROWSER-CHAT-03 — Agent tool endpoints ---
    // 6 endpoints under /api/browsers/:id/agent/{open|observe|act|extract|screenshot|point}.
    // Each one parses+validates body, calls the tool handler, returns JSON or
    // 4xx with { error }. Handlers may THROW (becomes 500) or RETURN { error }
    // (passed through as 200 with structured error -- failsoft to agent).
    // These MUST come before /interact and /:id-DELETE so a future /agent/foo
    // does not collide with the catch-all interactMatch shape below.
    const agentOpenMatch = matchRoute(pathname, "/api/browsers/:id/agent/open");
    if (agentOpenMatch && method === "POST") {
      try {
        const body = (await req.json()) as { url?: string };
        if (typeof body.url !== "string" || !body.url) {
          return json({ error: "browser_open: url (string) is required" }, 400);
        }
        const result = await handleBrowserOpen(browserService, agentOpenMatch.id, { url: body.url });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/open failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentObserveMatch = matchRoute(pathname, "/api/browsers/:id/agent/observe");
    if (agentObserveMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as {
          full?: unknown; max?: unknown; max_elements?: unknown; screenshot?: unknown;
        };
        const result = await handleBrowserObserve(browserService, agentObserveMatch.id, {
          full: typeof body.full === "boolean" ? body.full : undefined,
          max: typeof body.max === "number" ? body.max : undefined,
          max_elements: typeof body.max_elements === "number" ? body.max_elements : undefined,
          screenshot: typeof body.screenshot === "boolean" ? body.screenshot : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/observe failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentActMatch = matchRoute(pathname, "/api/browsers/:id/agent/act");
    if (agentActMatch && method === "POST") {
      try {
        const body = (await req.json()) as Record<string, unknown>;
        // Args (ref/element_id, action enum, ref-vs-page requirements) are
        // validated by the handler — single source of truth, no drift.
        const result = await handleBrowserAct(browserService, agentActMatch.id, {
          ref: typeof body.ref === "number" ? body.ref : undefined,
          element_id: typeof body.element_id === "number" ? body.element_id : undefined,
          action: body.action as BrowserActAction,
          text: typeof body.text === "string" ? body.text : undefined,
          value: typeof body.value === "string" ? body.value : undefined,
          key: typeof body.key === "string" ? body.key : undefined,
          dy: typeof body.dy === "number" ? body.dy : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/act failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentExtractMatch = matchRoute(pathname, "/api/browsers/:id/agent/extract");
    if (agentExtractMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { fields?: unknown; schema?: unknown };
        const result = await handleBrowserExtract(browserService, agentExtractMatch.id, {
          fields: (body.fields && typeof body.fields === "object") ? body.fields as Record<string, unknown> : undefined,
          schema: (body.schema && typeof body.schema === "object") ? body.schema as Record<string, unknown> : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/extract failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentScreenshotMatch = matchRoute(pathname, "/api/browsers/:id/agent/screenshot");
    if (agentScreenshotMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { full_page?: unknown };
        const full_page = typeof body.full_page === "boolean" ? body.full_page : undefined;
        const result = await handleBrowserScreenshot(browserService, agentScreenshotMatch.id, { full_page });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/screenshot failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentPointMatch = matchRoute(pathname, "/api/browsers/:id/agent/point");
    if (agentPointMatch && method === "POST") {
      try {
        const body = (await req.json()) as { description?: unknown };
        if (typeof body.description !== "string" || !body.description.trim()) {
          return json({ error: "browser_point: description (non-empty string) is required" }, 400);
        }
        const result = await handleBrowserPoint(browserService, agentPointMatch.id, {
          description: body.description,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/point failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentGetTextMatch = matchRoute(pathname, "/api/browsers/:id/agent/get-text");
    if (agentGetTextMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { ref?: unknown; max?: unknown };
        const result = await handleBrowserGetText(browserService, agentGetTextMatch.id, {
          ref: typeof body.ref === "number" ? body.ref : undefined,
          max: typeof body.max === "number" ? body.max : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/get-text failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentReadScreenMatch = matchRoute(pathname, "/api/browsers/:id/agent/read-screen");
    if (agentReadScreenMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { question?: unknown; full_page?: unknown };
        const result = await handleBrowserReadScreen(browserService, agentReadScreenMatch.id, {
          question: typeof body.question === "string" ? body.question : undefined,
          full_page: typeof body.full_page === "boolean" ? body.full_page : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/read-screen failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentEvalMatch = matchRoute(pathname, "/api/browsers/:id/agent/eval");
    if (agentEvalMatch && method === "POST") {
      try {
        const body = (await req.json()) as { expression?: unknown };
        if (typeof body.expression !== "string" || !body.expression.trim()) {
          return json({ error: "browser_eval: expression (non-empty string) is required" }, 400);
        }
        const result = await handleBrowserEval(browserService, agentEvalMatch.id, {
          expression: body.expression,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/eval failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentSaveStateMatch = matchRoute(pathname, "/api/browsers/:id/agent/save-state");
    if (agentSaveStateMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { handle?: unknown };
        const result = await handleBrowserSaveState(browserService, agentSaveStateMatch.id, {
          handle: typeof body.handle === "string" ? body.handle : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/save-state failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    const agentLoadStateMatch = matchRoute(pathname, "/api/browsers/:id/agent/load-state");
    if (agentLoadStateMatch && method === "POST") {
      try {
        const body = (await req.json().catch(() => ({}))) as { handle?: unknown; from_external?: unknown; from_jarvis?: unknown };
        const result = await handleBrowserLoadState(browserService, agentLoadStateMatch.id, {
          handle: typeof body.handle === "string" ? body.handle : undefined,
          from_external: typeof body.from_external === "boolean" ? body.from_external : undefined,
          // Deprecated alias, still accepted for back-compat.
          from_jarvis: typeof body.from_jarvis === "boolean" ? body.from_jarvis : undefined,
        });
        return json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /agent/load-state failed:`, msg);
        return json({ error: msg }, 500);
      }
    }

    // --- Native browser pane teardown hook ---
    // DELETE /api/browsers/:id/cdp-target — fired by the client when a native
    // browser pane is really closed (useProjectLayout). The path keeps its
    // historical name; there is no Electron CDP target to unregister anymore, but
    // the native pane has no server-side BrowserService context (onDestroy never
    // runs for it), so this is the moment to flush its per-context agent caches +
    // Moondream vision budget so the maps don't outlive the closed view.
    const cdpRegisterMatch = matchRoute(pathname, "/api/browsers/:id/cdp-target");
    if (cdpRegisterMatch && method === "DELETE") {
      clearBrowserCaches(cdpRegisterMatch.id);
      resetMoondreamCounter(cdpRegisterMatch.id);
      return json({ ok: true });
    }

    // --- Phase 30 BROWSER-CHAT-04 — DOM info at a viewport point ---
    // Backs the Cursor Cmd+Shift+E select-element overlay. Pure read endpoint:
    // returns DOM path + CSS selector + bbox + truncated text for the element
    // at (x, y), or 404 if nothing resolves there. Also serves agent flows
    // that want to query DOM context without invoking the full observe path.
    const inspectMatch = matchRoute(pathname, "/api/browsers/:id/inspect");
    if (method === "POST" && inspectMatch) {
      const body = await readJSON(req);
      const x = Number(body?.x);
      const y = Number(body?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return errorResponse(400, "x and y required");
      }
      try {
        const info = await browserService.resolveElementAtPoint(inspectMatch.id, { x, y });
        if (!info) return errorResponse(404, "Element not found at point");
        return json(info);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /inspect failed:`, msg);
        return errorResponse(500, `Inspect failed: ${msg}`);
      }
    }

    // --- 4.2 — descrizione COMPLETA dell'elemento sotto il punto ---
    // Rotta a parte, e non un flag su /inspect, perché le due hanno cadenze
    // opposte: /inspect lo chiama l'hover ogni 100 ms e deve restare a costo
    // zero, questa la chiama il CLICK e in cambio fa markup + stile calcolato
    // + uno screenshot ritagliato. `?screenshot=0` per chi vuole solo il DOM.
    const describeMatch = matchRoute(pathname, "/api/browsers/:id/describe-element");
    if (method === "POST" && describeMatch) {
      const body = await readJSON(req);
      const x = Number(body?.x);
      const y = Number(body?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return errorResponse(400, "x and y required");
      }
      try {
        const info = await browserService.describeElementAtPoint(
          describeMatch.id,
          { x, y },
          { screenshot: body?.screenshot !== false },
        );
        if (!info) return errorResponse(404, "Element not found at point");
        return json(info);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Routes/browser] /describe-element failed:`, msg);
        return errorResponse(500, `Describe failed: ${msg}`);
      }
    }

    // --- Interact (unified REST endpoint for agents) ---
    const interactMatch = matchRoute(pathname, "/api/browsers/:id/interact");
    if (method === "POST" && interactMatch) {
      const body = await readJSON(req);
      if (!body?.action) return errorResponse(400, "action required");
      const id = interactMatch.id;
      // A hosted context moves with the Mac's pane: the toolbar actions a viewer
      // sends over REST go to it, like its input does over the socket.
      if (nativeHosts?.isHosting(id)) {
        const action = String(body.action);
        if (action === "navigate" || action === "back" || action === "forward" || action === "reload") {
          if (action === "navigate" && !body.url) return errorResponse(400, "url required");
          nativeHosts.command(id, { type: "host_nav", action, ...(action === "navigate" ? { url: String(body.url) } : {}) });
          return json({ ok: true, host: true });
        }
        if (action === "click" || action === "type" || action === "keypress" || action === "scroll") {
          // All of it, as the socket carries it: a mirror's tap or scroll names its
          // element and place (BROWSER-DOM-LAYOUT-02/03), and its pixels alone
          // would land on something else in the Mac's layout.
          const payload = inputPayloadSchema.safeParse(body);
          if (!payload.success) return errorResponse(400, "invalid input");
          nativeHosts.command(id, { type: "host_input", action, payload: payload.data });
          return json({ ok: true, host: true });
        }
      }
      try {
        switch (body.action) {
          case "navigate":
            if (!body.url) return errorResponse(400, "url required");
            // Fresh page = fresh vision budget: a multi-step flow that navigates
            // shouldn't stay throttled by the previous page's read_screen calls.
            resetMoondreamCounter(id);
            return json(await browserService.navigate(id, body.url));

          case "click":
            if (body.x == null || body.y == null) return errorResponse(400, "x and y required");
            await browserService.click(id, body.x, body.y, { button: body.button, modifiers: body.modifiers });
            return json({ ok: true });

          case "type":
            if (!body.text) return errorResponse(400, "text required");
            await browserService.type(id, body.text);
            return json({ ok: true });

          case "keypress":
            if (!body.key) return errorResponse(400, "key required");
            await browserService.keypress(id, body.key);
            return json({ ok: true });

          case "scroll":
            await browserService.scroll(id, body.x || 0, body.y || 0, body.deltaX || 0, body.deltaY || 0);
            return json({ ok: true });

          case "hover":
            if (body.x == null || body.y == null) return errorResponse(400, "x and y required");
            await browserService.hover(id, body.x, body.y);
            return json({ ok: true });

          case "evaluate": {
            if (!body.script) return errorResponse(400, "script required");
            const evalResult = await browserService.evaluate(id, body.script);
            return json({ result: evalResult });
          }

          case "screenshot": {
            const buf = await browserService.screenshot(id, { format: body.format, quality: body.quality, fullPage: body.fullPage });
            return new Response(buf as unknown as BodyInit, { headers: { "Content-Type": body.format === "png" ? "image/png" : "image/jpeg", "Cache-Control": "no-cache" } });
          }

          case "snapshot": {
            const snap = await browserService.accessibilitySnapshot(id);
            return json(snap);
          }

          case "click_selector":
            if (!body.selector) return errorResponse(400, "selector required");
            await browserService.clickSelector(id, body.selector, { button: body.button });
            return json({ ok: true });

          case "fill":
            if (!body.selector || body.value == null) return errorResponse(400, "selector and value required");
            await browserService.fillSelector(id, body.selector, body.value);
            return json({ ok: true });

          case "save_cookies":
            await browserService.saveCookies(id);
            return json({ ok: true });

          case "load_cookies":
            await browserService.loadCookies(id);
            return json({ ok: true });

          case "back":
            return json(await browserService.goBack(id));

          case "forward":
            return json(await browserService.goForward(id));

          case "reload":
            await browserService.reload(id);
            return json({ ok: true });

          case "resize":
            if (!body.width || !body.height) return errorResponse(400, "width and height required");
            await browserService.resize(id, body.width, body.height);
            return json({ ok: true });

          default:
            return errorResponse(400, `Unknown action: ${body.action}`);
        }
      } catch (err: any) {
        return errorResponse(500, `Interact failed: ${err.message}`);
      }
    }

    // --- Snapshot (screenshot) ---
    const snapMatch = matchRoute(pathname, "/api/browsers/:id/snapshot");
    if (method === "GET" && snapMatch) {
      try {
        const format = url.searchParams.get("format") === "png" ? "png" : "jpeg";
        const buf = await browserService.screenshot(snapMatch.id, { format });
        return new Response(buf as unknown as BodyInit, { headers: { "Content-Type": format === "png" ? "image/png" : "image/jpeg", "Cache-Control": "no-cache" } });
      } catch (err: any) {
        return errorResponse(500, `Snapshot failed: ${err.message}`);
      }
    }

    // --- Accessibility snapshot (text-based, for agents) ---
    const a11yMatch = matchRoute(pathname, "/api/browsers/:id/a11y");
    if (method === "GET" && a11yMatch) {
      try {
        const snap = await browserService.accessibilitySnapshot(a11yMatch.id);
        const text = `URL: ${snap.url}\nTitle: ${snap.title}\n\n${snap.ariaSnapshot}`;
        return new Response(text, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      } catch (err: any) {
        return errorResponse(500, `A11y snapshot failed: ${err.message}`);
      }
    }

    // --- Console messages ---
    const consoleMatch = matchRoute(pathname, "/api/browsers/:id/console");
    if (method === "GET" && consoleMatch) {
      return json(browserService.getConsoleMessages(consoleMatch.id));
    }

    // --- Delete context ---
    const deleteMatch = matchRoute(pathname, "/api/browsers/:id");
    if (method === "DELETE" && deleteMatch) {
      await browserService.destroyContext(deleteMatch.id);
      // Engine switch (task 54601eeb): a genuine pane close (NOT an engine-switch
      // destroy+recreate) must release the sidecar ref this pane held + clear its
      // engine hint, so the ref-counted Chromium reaps once no chromium pane
      // remains. Idempotent + safe for native/unknown contexts.
      // Idempotente e innocua anche per una pane che non ha mai toccato il
      // Chromium: non serve più chiedersi se la capacità è «accesa».
      browserEngineRegistry.release(deleteMatch.id);
      browserService.setEngineHint(deleteMatch.id, "default");
      // NIENTE broadcast qui: la DELETE la chiama sempre il client che ha GIÀ
      // chiuso la sua pane (usePaneLifecycle / useProjectLayout / useBrowserContexts),
      // e la chiusura sugli ALTRI device passa da `browser:close-pane`. Il vecchio
      // `browser-deleted` non lo ascoltava nessuno — un frame nel vuoto, per di
      // più con un nome fuori dalla convenzione `namespace:evento`.
      return json({ ok: true });
    }

    return null;
  };
}
