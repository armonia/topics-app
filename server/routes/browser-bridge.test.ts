/**
 * IL PONTE MCP DEL BROWSER — chi entra, e SU QUALE PANNELLO finisce.
 *
 * Le sei rotte `…/browser/*` sono la porta da cui una CLI guida il browser di
 * Topics, e finora l'unica parte davvero senza rete era la più ramificata: la
 * RISOLUZIONE DEL CONTESTO. Lo stesso `contextId` può nascere da tre posti —
 * una chat topic, un task di board, un terminale — e ogni rotta lo ricava a
 * modo suo (open-pane ha tre rami suoi, le altre passano da
 * `resolveBrowserContext`, due accettano un override esplicito da validare
 * contro l'inventario vivo). Sbagliare ramo non dà un errore: dà un pannello
 * INVISIBILE guidato al posto di quello che l'umano guarda — il guasto
 * originale che aveva prodotto il broadcast-prima-del-dispatch.
 *
 * Cosa NON si finge qui: il dispatcher dei tool e l'inventario delle schede
 * sono quelli veri. Finto è solo il `BrowserService` (`navigate`,
 * `getOrCreate`, `listContexts`, `destroyContext`), così le asserzioni cadono
 * sul contextId che il ponte ha SCELTO, non su un mock del ponte stesso.
 * @covers BROWSER-CHAT-03
 * @covers BROWSER-CHAT-04
 * @covers BROWSER-CHAT-05
 * @covers GENUI-05
 * @covers TOPIC-BROWSER-06
 */
import { createBackgroundPages, setBackgroundPages } from "../browser-background-host";
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserBridgeRouter, type TerminalSessionRef } from "./browser-bridge";
import { SURFACE_NOTES } from "./browser-open-pane-flow";
import type { AppContext, Topic } from "../types";
import type { BrowserService } from "../browser-service";
import type { PortOwnerDeps } from "../lib/port-project-owner";
import { nativeDelegateRegistry } from "../browser-native-delegate";
import { warnBridgeServerError } from "../lib/browser-bridge-warn";

// The daemon token: the only credential the routes accept.
const TOKEN = "c".repeat(64);

function makeTopic(id: string, over: Partial<Topic> = {}): Topic {
  return {
    id,
    name: `Topic ${id}`,
    slug: id,
    parentId: null,
    links: [],
    sessionKey: `topic:${id}`,
    color: "#000",
    icon: "MessageSquare",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archived: false,
    ...over,
  } as Topic;
}

interface HarnessOpts {
  /** Build senza browser: ogni rotta che ne ha bisogno deve rispondere 503. */
  noService?: boolean;
  /** URL finale di `navigate` (per il caso redirect). Default: quello chiesto. */
  navigateTo?: string;
  /** `destroyContext` esplode: è il caso di una pane solo-nativa, senza contesto headless. */
  destroyThrows?: boolean;
  /**
   * Dà al contesto finto uno `storageState()`, cioè quel che serve a
   * `browser_save_state` per riuscire. Senza, l'export esplode e il tool
   * risponde `{error}` — che è esattamente l'altro caso da provare.
   */
  storageState?: { cookies: unknown[]; origins: unknown[] };
  /**
   * «Una pane si è agganciata al contextId?» — il segnale con cui open-pane
   * decide se armare il ripiego `browser:force-open` e cosa rispondere.
   * Default `true` (il caso normale: la finestra c'è e monta il pannello).
   * `false` = nessuna finestra la prende; `"dopo-force-open"` = la prende solo
   * dopo che il ripiego è stato emesso, che è il caso che il ripiego esiste
   * per coprire.
   */
  paneAttached?: boolean | "dopo-force-open";
  /**
   * Makes the navigation blow up (no headless browser, dead page): `true`
   * throws a plain Error, any other value is thrown as it is.
   */
  navigateThrows?: unknown;
  /**
   * Makes `listContexts` throw (the inventory read blew up): a string becomes
   * the message of an Error, any other value is thrown as it is.
   */
  listContextsThrows?: unknown;
  /**
   * Makes the dispatcher throw this value as it is, before any handler runs:
   * `setAgentAction` is the first call it makes on the service.
   */
  dispatchThrows?: unknown;
  /** Makes every page evaluation reject with this message (a native delegate that gave up). */
  evalRejects?: string;
  /**
   * Fake for the port→project resolver (task f9cf765e): defaults to "nobody
   * listens, no cwd" so the existing open-pane tests (all `https://…` URLs,
   * out of scope for the check anyway) stay a silent no-op.
   */
  portOwnerDeps?: PortOwnerDeps;
  /** Raw registry role used to prove direct browser routes fail closed. */
  globalCoordinatorTopicIds?: string[];
  /** Child topic id → the chat whose window shows its browser (spawn chain root). */
  hostOf?: Record<string, string>;
  /**
   * Live headless contexts the fake BrowserService reports through `getUrl`:
   * contextId → current page url. Absent = no live context (null), so the
   * auto-open falls back to the persisted url exactly as before.
   */
  liveUrls?: Record<string, string>;
}

function harness(opts: HarnessOpts = {}) {
  const topics = new Map<string, Topic>();
  const terminals = new Map<string, TerminalSessionRef>();
  const taskOfTopic = new Map<string, { id: string }>();
  const taskOfPrefix = new Map<string, { text: string }>();
  const contexts: Array<{ id: string; url?: string; title?: string }> = [];

  const broadcasts: Array<Record<string, unknown> & { type: string }> = [];
  /** Le scritture del record `task-browser-tabs:<taskId>` (il db resta fuori). */
  const persisted: Array<{ taskId: string; contextId: string; url: string; title: string }> = [];
  const loginAttached: Array<{ contextId: string; handle: string }> = [];
  /**
   * Traccia UNICA di persistenza e broadcast, in ordine: la tab del task deve
   * essere scritta PRIMA di essere annunciata, altrimenti un dispatch senza
   * finestre aperte la perde di nuovo.
   */
  const order: string[] = [];
  const saved: string[] = [];
  const destroyed: string[] = [];
  const navigatedTopics = new Set<string>();
  /** Il PRIMO effetto del dispatcher vero: dice su quale contesto è atterrato. */
  const dispatchedOn: string[] = [];
  const navigations: Array<{ contextId: string; url: string }> = [];
  /** Su quali contextId la rotta ha chiesto «c'è una pane viva?». */
  const attachChecks: string[] = [];
  const evaluations: Array<{ contextId: string; expression: string }> = [];
  const globalCoordinatorTopicIds = new Set(opts.globalCoordinatorTopicIds ?? []);

  const page = (contextId: string) => ({
    replEvaluate: async (expression: string) => {
      evaluations.push({ contextId, expression });
      if (opts.evalRejects) throw new Error(opts.evalRejects);
      return "42";
    },
    waitForLoadState: async () => {},
    viewportSize: () => null,
    evaluate: async () => { throw new Error("pagina finta: niente evaluate"); },
  });

  const service = {
    listContexts: () => {
      const thrown = opts.listContextsThrows;
      if (typeof thrown === "string") throw new Error(thrown);
      if (thrown !== undefined) throw thrown;
      return contexts;
    },
    setAgentAction: (contextId: string) => {
      if (opts.dispatchThrows !== undefined) throw opts.dispatchThrows;
      dispatchedOn.push(contextId);
    },
    broadcastAgentActive: () => {},
    navigate: async (contextId: string, url: string) => {
      navigations.push({ contextId, url });
      if (opts.navigateThrows === true) throw new Error("niente browser headless");
      if (opts.navigateThrows !== undefined) throw opts.navigateThrows;
      return { url: opts.navigateTo ?? url, title: "Titolo" };
    },
    getOrCreate: async (contextId: string) => ({
      page: page(contextId),
      context: opts.storageState ? { storageState: async () => opts.storageState } : undefined,
    }),
    // A fake capture that is NOT empty: read-screen hands it to the vision
    // model, and the bytes are the only thing that says the pane was ready.
    screenshot: async () => Buffer.from("fake pixels"),
    getUrl: (id: string) => {
      const url = opts.liveUrls?.[id];
      return url ? { url, title: "Viva" } : null;
    },
    destroyContext: async (id: string) => {
      if (opts.destroyThrows) throw new Error("nessun contesto headless per questa pane");
      destroyed.push(id);
    },
  } as unknown as BrowserService;

  const ctx = {
    db: {
      query: (sql: string) => ({
        get: (_scope: string, value: string) => {
          const topicId = sql.includes("topics.session_key")
            ? [...topics.values()].find((topic) => topic.sessionKey === value)?.id
            : value;
          return topicId && globalCoordinatorTopicIds.has(topicId)
            ? {
                scope: "global",
                topic_id: topicId,
                created_at: "2026-09-04T00:00:00.000Z",
                updated_at: "2026-09-04T00:00:00.000Z",
              }
            : null;
        },
      }),
    },
    json: (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    // Copia fedele di utils.ts:matchRoute — confronta prima il NUMERO di
    // segmenti, ed è la ragione per cui montare questo router dov'era open-pane
    // non scavalca le rotte a cinque segmenti di topics.ts.
    matchRoute: (pathname: string, pattern: string): Record<string, string> | null => {
      const pp = pattern.split("/");
      const xp = pathname.split("/");
      if (pp.length !== xp.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < pp.length; i++) {
        if (pp[i].startsWith(":")) params[pp[i].slice(1)] = decodeURIComponent(xp[i]);
        else if (pp[i] !== xp[i]) return null;
      }
      return params;
    },
    broadcastToAll: (msg: Record<string, unknown> & { type: string }) => { broadcasts.push(msg); order.push(`broadcast:${msg.type}`); },
    getTopicById: (id: string) => topics.get(id) ?? null,
    getTopicBySessionKey: (key: string) => [...topics.values()].find((t) => t.sessionKey === key) ?? null,
    loadTopics: () => ({ topics: Object.fromEntries(topics) }),
    saveSingleTopic: (t: Topic) => { saved.push(t.id); topics.set(t.id, t); },
  } as unknown as AppContext;

  const router = createBrowserBridgeRouter(ctx, {
    getTerminalSessionById: (id) => terminals.get(id),
    taskForTopic: (topicId) => taskOfTopic.get(topicId) ?? null,
    taskByIdPrefix: (prefix) => taskOfPrefix.get(prefix) ?? null,
    browserNavigatedTopics: navigatedTopics,
    persistTaskTab: (taskId, contextId, url, title) => { persisted.push({ taskId, contextId, url, title: title ?? "" }); order.push("persist"); },
    attachLoginHandle: (contextId, handle) => { loginAttached.push({ contextId, handle }); order.push("login-attach"); },
    paneAttachedTo: (contextId) => {
      attachChecks.push(contextId);
      if (opts.paneAttached === false) return false;
      if (opts.paneAttached === "dopo-force-open") {
        return broadcasts.some((b) => b.type === "browser:force-open");
      }
      return true;
    },
    // Le attese vere sono da secondi: qui bastano pochi millisecondi, o ogni
    // test del ramo «nessuna pane» pagherebbe due finestre piene.
    paneWaitMs: 20,
    portOwnerDeps: opts.portOwnerDeps ?? { findListener: async () => null, cwdForPid: async () => null },
    browserHostTopicOf: (topic) => opts.hostOf?.[topic.id],
  }, opts.noService ? undefined : service);

  const post = async (path: string, body?: unknown, headers: Record<string, string> = { "x-daemon-token": TOKEN }) => {
    const url = new URL(`http://topics.test${path}`);
    const req = new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return router(req, url, url.pathname, "POST");
  };

  return {
    router, post,
    topics, terminals, taskOfTopic, taskOfPrefix, contexts,
    broadcasts, persisted, loginAttached, order, saved, destroyed, navigatedTopics, dispatchedOn, navigations, evaluations, attachChecks,
    addTopic: (id: string, over?: Partial<Topic>) => { const t = makeTopic(id, over); topics.set(id, t); return t; },
    addTerminal: (id: string) => { terminals.set(id, { id, name: `Terminal ${id}`, cwd: "/tmp" }); },
    typed: (type: string) => broadcasts.filter((b) => b.type === type),
  };
}

let savedTopicsHome: string | undefined;
let tokenHome: string;
beforeEach(() => {
  savedTopicsHome = process.env.TOPICS_HOME;
  tokenHome = mkdtempSync(join(tmpdir(), "browser-bridge-token-"));
  writeFileSync(join(tokenHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = tokenHome;
});
afterEach(() => {
  if (savedTopicsHome === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = savedTopicsHome;
  rmSync(tokenHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// La risoluzione del contesto: topic, task, terminale, niente.
// ---------------------------------------------------------------------------
describe("risoluzione del contesto — le tre provenienze di un contextId", () => {
  test("il coordinatore registrato non può aggirare il profilo MCP tramite le route browser dirette", async () => {
    const h = harness({ globalCoordinatorTopicIds: ["global"] });
    h.addTopic("global", { projectPath: "/corrupt-binding" });

    const bySession = await h.post("/api/sessions/topic%3Aglobal/browser/open-pane", { url: "https://example.com/" });
    const byTopic = await h.post("/api/topics/global/browser/focus-pane");

    expect(bySession!.status).toBe(403);
    expect(byTopic!.status).toBe(403);
    expect(await bySession!.json()).toMatchObject({ code: "orchestrator_topic_invariant" });
    expect(await byTopic!.json()).toMatchObject({ code: "orchestrator_topic_invariant" });
    expect(h.navigations).toEqual([]);
    expect(h.broadcasts).toEqual([]);
  });

  test("chat topic: l'indirizzo per :id e quello per :sessionKey portano allo STESSO pannello", async () => {
    const h = harness();
    h.addTopic("t1");

    const byId = await h.post("/api/topics/t1/browser/focus-pane");
    const bySession = await h.post("/api/sessions/topic%3At1/browser/focus-pane");

    expect(await byId!.json()).toEqual({ ok: true, contextId: "t1", mounted: true });
    // La sessionKey arriva percent-encoded dal sottoprocesso MCP: senza
    // decodifica `topic%3At1` non troverebbe nessuna topic e finirebbe in 404.
    expect(await bySession!.json()).toEqual({ ok: true, contextId: "t1", mounted: true });
  });

  test("un pannello già aperto vince sull'id della topic (browserState.contextId)", async () => {
    const h = harness();
    h.addTopic("t1", { browserState: { url: "https://x", contextId: "ctx-esistente", lastActiveAt: 1 } });

    const resp = await h.post("/api/topics/t1/browser/focus-pane");

    expect(await resp!.json()).toEqual({ ok: true, contextId: "ctx-esistente", mounted: true });
  });

  test("terminale: la sessionKey che non è di nessuna chat diventa term-<id>, non un 404", async () => {
    const h = harness();
    h.addTerminal("term-abc");

    const resp = await h.post("/api/sessions/term-abc/browser/focus-pane");

    expect(await resp!.json()).toEqual({ ok: true, contextId: "term-term-abc", mounted: true });
  });

  test("sessione senza chat né terminale ⇒ 404 che dice come uscirne", async () => {
    const h = harness();

    const resp = await h.post("/api/sessions/fantasma/browser/focus-pane");

    expect(resp!.status).toBe(404);
    expect((await resp!.json()).error).toContain("browser_list_tabs");
  });

  test("topic id inesistente ⇒ 404 (e NON ripiega sul terminale omonimo)", async () => {
    const h = harness();
    h.addTerminal("t1");

    const resp = await h.post("/api/topics/t1/browser/focus-pane");

    // La forma :id parla di topic: se la topic non c'è la richiesta è sbagliata,
    // non «prova anche fra i terminali».
    expect(resp!.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// focus-pane: a headless context no window shows must end up MOUNTED from
// here, not just signalled to a listener that isn't there (card 6e893f97:
// `open_browser_pane` + `browser_focus_tab` answered "NO visible pane is
// mounted" and the page stayed invisible on both desktop and web).
// ---------------------------------------------------------------------------
describe("focus-pane — deve MONTARE il pannello, non solo segnalarlo", () => {
  test("nessuna pane si aggancia al broadcast ⇒ ripiego force-open con l'URL vivo del contesto", async () => {
    const h = harness({ paneAttached: false, liveUrls: { t1: "https://example.com/admin" } });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/focus-pane");

    expect(await resp!.json()).toEqual({ ok: true, contextId: "t1", mounted: false });
    expect(h.typed("browser:focus-pane")).toEqual([{ type: "browser:focus-pane", contextId: "t1" }]);
    expect(h.typed("browser:force-open")).toEqual([
      { type: "browser:force-open", contextId: "t1", url: "https://example.com/admin" },
    ]);
  });

  test("il ripiego funziona: la pane si aggancia dopo force-open ⇒ mounted true", async () => {
    const h = harness({ paneAttached: "dopo-force-open", liveUrls: { t1: "https://example.com/admin" } });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/focus-pane");

    expect(await resp!.json()).toEqual({ ok: true, contextId: "t1", mounted: true });
    expect(h.typed("browser:force-open")).toHaveLength(1);
  });

  test("una finestra prende già il broadcast ⇒ nessun force-open (il ripiego non raddoppia i pannelli)", async () => {
    const h = harness({ liveUrls: { t1: "https://example.com/admin" } });
    h.addTopic("t1");

    await h.post("/api/topics/t1/browser/focus-pane");

    expect(h.typed("browser:force-open")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// open-pane: il ramo scelto decide CHI apre il pannello.
// ---------------------------------------------------------------------------
describe("open-pane — one browser per chat, whatever the agent calls its tabs", () => {
  test("two opens with different names on the same chat land on ONE context, with no extra tab", async () => {
    const h = harness();
    h.addTopic("t1");

    const a = await h.post("/api/topics/t1/browser/open-pane", { url: "https://a.test/", name: "Faro Finto" });
    const b = await h.post("/api/topics/t1/browser/open-pane", { url: "https://b.test/", name: "Segnaposto" });

    expect(((await a!.json()) as { contextId: string }).contextId).toBe("t1");
    expect(((await b!.json()) as { contextId: string }).contextId).toBe("t1");
    expect(new Set(h.typed("browser:navigate").map((m) => m.contextId))).toEqual(new Set(["t1"]));
    expect(h.typed("browser:force-open")).toEqual([]);
    expect(h.typed("browser:navigate").every((m) => !("hostTopicId" in m))).toBe(true);
  });

  test("a spawned child keeps its own context but is shown in the window of the chat that spawned it", async () => {
    const h = harness({ hostOf: { child: "parent" } });
    h.addTopic("parent");
    h.addTopic("child");

    const resp = await h.post("/api/topics/child/browser/open-pane", { url: "https://booking.test/", name: "Terza opzione" });

    expect(((await resp!.json()) as { contextId: string }).contextId).toBe("child");
    expect(h.typed("browser:navigate")).toEqual([
      { type: "browser:navigate", topicId: "child", contextId: "child", url: "https://booking.test/", hostTopicId: "parent" },
    ]);
  });
});

describe("open-pane — an agent's chat keeps its browser in its own section (10/11)", () => {
  for (const [label, over] of [
    ["Jarvis channel/cron chat", { parentId: "jarvis-canali" }],
    ["sub-agent", { subagentOf: "topic:parent" }],
    ["dispatched card", { mcpPolicy: "bridge-only" }],
  ] as const) {
    test(`${label}: page loads, no pane announced, no forced window`, async () => {
      const h = harness();
      h.addTopic("agent", over as Partial<Topic>);
      const resp = await h.post("/api/topics/agent/browser/open-pane", { url: "https://example.com/" });
      expect(resp!.status).toBe(200);
      expect(h.navigations).toEqual([{ contextId: "agent", url: "https://example.com/" }]);
      expect(h.typed("browser:navigate")).toEqual([]);
      expect(h.typed("browser:force-open")).toEqual([]);
      expect(h.typed("browser:file-sheet")).toEqual([{ type: "browser:file-sheet", contextId: "agent", url: "https://example.com/", hostTopicId: "agent" }]);
    });
  }

  test("a sub-agent's page is filed in its parent chat, and its close says so", async () => {
    const h = harness({ hostOf: { agent: "parent" } });
    h.addTopic("agent", { subagentOf: "topic:parent" } as Partial<Topic>);
    await h.post("/api/topics/agent/browser/open-pane", { url: "https://example.com/" });
    await h.post("/api/topics/agent/browser/close-pane");
    const hosts = [...h.typed("browser:file-sheet"), ...h.typed("browser:close-pane")].map((f) => f.hostTopicId);
    expect(hosts).toEqual(["parent", "parent"]);
  });

  test("a chat Attilio opened still mounts its pane", async () => {
    const h = harness();
    h.addTopic("mine");
    await h.post("/api/topics/mine/browser/open-pane", { url: "https://example.com/" });
    expect(h.typed("browser:navigate")).toHaveLength(1);
  });
});

describe("open-pane — tre rami, tre pannelli diversi", () => {
  test("chat: broadcast PRIMA del dispatch, poi la navigazione sullo stesso contextId", async () => {
    const h = harness();
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    // The context travels back too (BROWSER-CHAT-05): it is what lets the chat
    // marker and `browser_focus_tab` find this exact page again.
    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "Titolo", visible: true, contextId: "t1", media: expect.stringContaining("media/browser/opened/") });
    // L'ordine è il fix del guasto: prima il client monta il pannello sotto
    // ctxId, poi ci si naviga dentro. Invertito, Playwright guidava un fantasma.
    expect(h.broadcasts[0]).toMatchObject({ type: "browser:navigate", topicId: "t1", contextId: "t1", url: "https://example.com/" });
    expect(h.navigations).toEqual([{ contextId: "t1", url: "https://example.com/" }]);
    // Seminata: il ripiego «ho visto un localhost nel testo» non deve riaprire
    // un pannello che l'agente ha già aperto di sua volontà.
    expect(h.navigatedTopics.has("t1")).toBe(true);
  });

  test("chat: se la navigazione redirige, il pannello visibile insegue l'URL finale", async () => {
    const h = harness({ navigateTo: "https://example.com/finale" });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/inizio" });

    expect(await resp!.json()).toEqual({ url: "https://example.com/finale", title: "Titolo", visible: true, contextId: "t1", media: expect.stringContaining("media/browser/opened/") });
    expect(h.typed("browser:navigate").map((b) => b.url)).toEqual([
      "https://example.com/inizio",
      "https://example.com/finale",
    ]);
  });

  test("task: apre la scheda DENTRO il drawer del task, e NAVIGA (non solo annuncia)", async () => {
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "", visible: true, contextId: "task-12345678-aaaaaaaaa", media: expect.stringContaining("media/browser/opened/"), note: SURFACE_NOTES["card"] });
    // contextId STABILE per (task, topic): riaprire riusa la stessa scheda.
    expect(h.typed("browser:open-task-tab")[0]).toMatchObject({
      taskId: "12345678-task",
      contextId: "task-12345678-aaaaaaaaa",
      url: "https://example.com/",
    });
    expect(h.typed("browser:navigate")).toEqual([]);
    // The defect of card 05105d29: this branch stopped at the broadcast and
    // answered "Opened" with the tab still on about:blank. The broadcast seeds
    // `initialUrl`, which the client reads ONLY at mount: an already mounted
    // tab would never have moved without this navigation.
    expect(h.navigations).toEqual([{ contextId: "task-12345678-aaaaaaaaa", url: "https://example.com/" }]);
    // Il legame va persistito, o l'observe/act successivo non ritrova la scheda.
    expect(h.saved).toEqual(["aaaaaaaa-topic"]);
    expect(h.topics.get("aaaaaaaa-topic")!.browserState).toMatchObject({
      url: "https://example.com/",
      contextId: "task-12345678-aaaaaaaaa",
    });
  });

  test("task: dopo un redirect la scheda insegue l'URL FINALE, e il record pure", async () => {
    const h = harness({ navigateTo: "https://example.com/finale" });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/inizio" });

    // The login case: a server action sets the cookie and redirects. If the tab
    // and the record stayed on the starting URL, the reviewer would open the
    // page that bounces to the login instead of the one behind it.
    expect(await resp!.json()).toMatchObject({ url: "https://example.com/finale", visible: true });
    expect(h.typed("browser:open-task-tab").map((m) => m.url)).toEqual([
      "https://example.com/inizio",
      "https://example.com/finale",
    ]);
    expect(h.persisted.map((p) => p.url)).toEqual([
      "https://example.com/inizio",
      "https://example.com/finale",
    ]);
  });

  test("task: se la navigazione fallisce la scheda resta, e la risposta lo DICE", async () => {
    const h = harness({ navigateThrows: true });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

    // Here the tab IS the task's delivery, and it is already written and
    // announced: a 500 would tell the agent it does not exist while it sits in
    // the drawer. The failure travels as a warning, same information, no lie.
    expect(resp!.status).toBe(200);
    const body = await resp!.json() as { visible: boolean; warning?: string };
    expect(body.visible).toBe(false);
    expect(body.warning).toContain("navigation failed");
    expect(h.persisted).toHaveLength(1);
  });

  // --- IL MANIFESTO: il nome È l'identità della tab ---
  //
  // Il guasto che questi test recintano: con un contextId stabile per (task,
  // topic) il SECONDO `open_browser_pane` navigava la prima tab invece di
  // aggiungerne una, quindi un task poteva consegnare UNA pagina sola.

  test("manifesto: due nomi diversi coniano due tab, non una che ri-naviga", async () => {
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/", name: "App" });
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://report.test/", name: "Report" });

    expect(h.persisted).toEqual([
      { taskId: "12345678-task", contextId: "task-12345678-napp", url: "https://app.test/", title: "App" },
      { taskId: "12345678-task", contextId: "task-12345678-nreport", url: "https://report.test/", title: "Report" },
    ]);
    // Il nome viaggia anche nel broadcast e nella risposta all'agente: è
    // l'etichetta pinnata (`titleSource:'agent'`), non il titolo della pagina.
    expect(h.typed("browser:open-task-tab").map((m) => m.title)).toEqual(["App", "Report"]);
  });

  test("manifesto: lo STESSO nome ri-naviga la sua tab (idempotente, niente doppioni)", async () => {
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/uno", name: "App" });
    // Stesso nome, slug identico anche se scritto diverso: «App» e «app» sono
    // la stessa superficie per l'umano, e devono esserlo per il manifesto.
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/due", name: "app" });

    expect(h.persisted.map((p) => p.contextId)).toEqual(["task-12345678-napp", "task-12345678-napp"]);
    expect(h.persisted[1].url).toBe("https://app.test/due");
  });

  test("manifesto: un nome fatto di soli simboli ricade sulla tab senza nome", async () => {
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    // `slugTabName("###")` è "" — coniare `task-…-n` collezionerebbe tutti i
    // nomi degeneri in UNA tab sola, che è peggio del ripiego.
    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://x.test/", name: "###" });

    expect(await resp!.json()).toEqual({ url: "https://x.test/", title: "", visible: true, contextId: "task-12345678-aaaaaaaaa", media: expect.stringContaining("media/browser/opened/"), note: SURFACE_NOTES["card"] });
    expect(h.persisted[0].contextId).toBe("task-12345678-aaaaaaaaa");
    expect(h.persisted[0].title).toBe("");
  });

  test("manifesto: fuori da un task il nome viene ignorato (nessun record di task)", async () => {
    const h = harness();
    h.addTopic("t1");

    await h.post("/api/topics/t1/browser/open-pane", { url: "https://x.test/", name: "App" });

    // Una chat qualsiasi non ha un manifesto: il pane-store globale etichetta
    // dal titolo di pagina, e scrivere `task-browser-tabs:*` da qui popolerebbe
    // il drawer di task che non l'hanno chiesto.
    expect(h.persisted).toEqual([]);
    expect(h.typed("browser:open-task-tab")).toEqual([]);
  });

  test("task: la scheda è SCRITTA prima di essere annunciata (un dispatch gira senza finestre)", async () => {
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

    expect(h.persisted).toEqual([{
      taskId: "12345678-task",
      contextId: "task-12345678-aaaaaaaaa",
      url: "https://example.com/",
      title: "",
    }]);
    // L'ORDINE è il punto: finché l'unico scrittore era il client, «nessuna
    // finestra Topics aperta» voleva dire tab persa. Se il broadcast precedesse
    // la scrittura, un crash nel mezzo lascerebbe di nuovo il task senza il suo
    // risultato.
    expect(h.order).toEqual(["persist", "broadcast:browser:open-task-tab"]);
  });

  test("chat e terminale non scrivono nessun record di task", async () => {
    const h = harness();
    h.addTopic("t1");
    h.addTerminal("abc");

    await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });
    await h.post("/api/sessions/abc/browser/open-pane", { url: "https://example.com/" });

    // `task-browser-tabs:<id>` esiste solo per i dispatch di board: scriverlo da
    // una chat qualsiasi popolerebbe il drawer di task che non l'hanno chiesto.
    expect(h.persisted).toEqual([]);
  });

  test("task: con TOPICS_TASK_BROWSER=0 il fork è spento e si torna al pannello di layout", async () => {
    const prev = process.env.TOPICS_TASK_BROWSER;
    process.env.TOPICS_TASK_BROWSER = "0";
    try {
      const h = harness(); // il kill-switch si legge alla COSTRUZIONE del router
      const topic = h.addTopic("aaaaaaaa-topic");
      h.taskOfTopic.set(topic.id, { id: "12345678-task" });

      await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

      expect(h.typed("browser:open-task-tab")).toEqual([]);
      expect(h.typed("browser:navigate")).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.TOPICS_TASK_BROWSER;
      else process.env.TOPICS_TASK_BROWSER = prev;
    }
  });

  test("terminale: apre il pannello ACCANTO al terminale, e naviga sullo stesso contextId", async () => {
    const h = harness();
    h.addTerminal("42");

    const resp = await h.post("/api/sessions/42/browser/open-pane", { url: "https://example.com/" });

    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "", visible: true, contextId: "term-42", media: expect.stringContaining("media/browser/opened/"), note: SURFACE_NOTES["terminal"] });
    expect(h.broadcasts).toEqual([{
      type: "browser:open-near-pane",
      paneId: "terminal:42",
      contextId: "term-42",
      url: "https://example.com/",
    }]);
    // Same shared sequence as the other two branches: the broadcast seeds the
    // pane, the navigation actually takes it to the URL. `term-<id>` is the id
    // observe/act resolve to as well, so it is the one that must be driven.
    expect(h.navigations).toEqual([{ contextId: "term-42", url: "https://example.com/" }]);
  });

  // A URL the navigation guard refuses must be rejected BEFORE the terminal
  // branch announces the pane: a 400 with the reason, and no pane opened on a
  // URL that will never load. Today the announce goes out first and the guard
  // fires later inside the dispatcher, which turns into a 500.
  for (const url of ["chrome://settings", "ftp://x"]) {
    test(`terminale: URL vietato ${url} ⇒ 400 col motivo, nessun pannello annunciato`, async () => {
      const h = harness();
      h.addTerminal("42");

      const resp = await h.post("/api/sessions/42/browser/open-pane", { url });

      // One snapshot, so a red run shows the status AND the stray broadcast
      // together instead of stopping at the first mismatch.
      expect({
        status: resp!.status,
        announced: h.typed("browser:open-near-pane").length,
        navigations: h.navigations,
      }).toEqual({ status: 400, announced: 0, navigations: [] });
      expect((await resp!.json()).error).toContain("not allowed");
    });
  }

  test("terminale: file:///etc/passwd ⇒ 400 e nessun pannello annunciato", async () => {
    // Only the status and the absence of effects are asserted: the message for
    // local files is not the scheme one, so pinning its wording would tie the
    // test to text the fix is free to change.
    const h = harness();
    h.addTerminal("42");

    const resp = await h.post("/api/sessions/42/browser/open-pane", { url: "file:///etc/passwd" });

    expect({
      status: resp!.status,
      announced: h.typed("browser:open-near-pane").length,
      navigations: h.navigations,
    }).toEqual({ status: 400, announced: 0, navigations: [] });
  });

  test("terminale con pane nativa registrata: URL vietato ⇒ 400, nessuna operazione alla pane", async () => {
    // Production shape: a WKWebView is the registered executor for term-42. The
    // refusal must come before the pane is announced and before any
    // browser_op reaches it.
    const h = harness();
    h.addTerminal("42");
    const sent: unknown[] = [];
    nativeDelegateRegistry.register("term-42", (msg) => { sent.push(msg); });
    try {
      const resp = await h.post("/api/sessions/42/browser/open-pane", { url: "chrome://settings" });

      expect({
        status: resp!.status,
        announced: h.typed("browser:open-near-pane").length,
        sent,
      }).toEqual({ status: 400, announced: 0, sent: [] });
    } finally {
      nativeDelegateRegistry.unregister("term-42");
    }
  });

  test("senza url ⇒ 400, su entrambi i rami", async () => {
    const h = harness();
    h.addTopic("t1");
    h.addTerminal("42");

    expect((await h.post("/api/topics/t1/browser/open-pane", {}))!.status).toBe(400);
    expect((await h.post("/api/sessions/42/browser/open-pane", {}))!.status).toBe(400);
    expect(h.broadcasts).toEqual([]);
  });

  test("build senza browser ⇒ 503 prima di qualunque broadcast", async () => {
    const h = harness({ noService: true });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    expect(resp!.status).toBe(503);
    expect(h.broadcasts).toEqual([]);
  });

  test("aprire e chiudere un pannello NON chiedono il token", async () => {
    const h = harness();
    h.addTopic("t1");

    // Asimmetria voluta e verificata qui perché è una scelta di sicurezza:
    // navigare un pannello non legge cookie e non espone gli URL altrui, mentre
    // import-chrome/list-tabs/:tool sì — e infatti sono dietro il token.
    const open = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" }, {});
    const close = await h.post("/api/topics/t1/browser/close-pane", {}, {});

    expect(open!.status).toBe(200);
    expect(close!.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// open-pane — the foreign-port warning (task f9cf765e): a localhost:PORT URL
// that answers from a DIFFERENT project, or does not answer at all, carries a
// `warning` field on the tool result, without ever blocking the navigation.
// ---------------------------------------------------------------------------
describe("open-pane — avviso quando la porta localhost è di un altro progetto", () => {
  test("chat: porta servita dal progetto della topic stessa ⇒ nessun avviso", async () => {
    const h = harness({
      portOwnerDeps: {
        findListener: async () => ({ pid: 111, command: "bun" }),
        cwdForPid: async () => "/Users/x/Projects/topics-app",
      },
    });
    h.addTopic("t1", { projectPath: "/Users/x/Projects/topics-app" });

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "http://localhost:3333/" });
    const body = await resp!.json();

    expect(body.warning).toBeUndefined();
  });

  test("chat: porta servita da un ALTRO progetto ⇒ warning prominente nel risultato", async () => {
    const h = harness({
      portOwnerDeps: {
        findListener: async () => ({ pid: 222, command: "node" }),
        cwdForPid: async () => "/Users/x/Projects/darkroom",
      },
    });
    h.addTopic("t1", { projectPath: "/Users/x/Projects/topics-app" });

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "http://localhost:3333/" });
    const body = await resp!.json();

    expect(body.warning).toContain("darkroom");
    expect(body.warning).toContain("222");
    // Not blocking: the navigation happened anyway.
    expect(h.navigations).toEqual([{ contextId: "t1", url: "http://localhost:3333/" }]);
  });

  test("chat: nessuno risponde sulla porta ⇒ segnalato, non silenzioso", async () => {
    const h = harness({ portOwnerDeps: { findListener: async () => null, cwdForPid: async () => null } });
    h.addTopic("t1", { projectPath: "/Users/x/Projects/topics-app" });

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "http://localhost:5173/" });
    const body = await resp!.json();

    expect(body.warning).toContain("5173");
  });

  test("un URL non-localhost non tocca nemmeno il resolver", async () => {
    let called = false;
    const h = harness({
      portOwnerDeps: {
        findListener: async () => { called = true; return null; },
        cwdForPid: async () => null,
      },
    });
    h.addTopic("t1", { projectPath: "/Users/x/Projects/topics-app" });

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });
    const body = await resp!.json();

    expect(body.warning).toBeUndefined();
    expect(called).toBe(false);
  });

  test("terminale: usa la cwd del terminale come progetto proprio", async () => {
    const h = harness({
      portOwnerDeps: {
        findListener: async () => ({ pid: 333, command: "vite" }),
        cwdForPid: async () => "/Users/x/Projects/other-app",
      },
    });
    h.terminals.set("42", { id: "42", name: "Terminal 42", cwd: "/Users/x/Projects/topics-app" });

    const resp = await h.post("/api/sessions/42/browser/open-pane", { url: "http://127.0.0.1:9000/" });
    const body = await resp!.json();

    expect(body.warning).toContain("other-app");
  });

  test("task: la scheda dentro il drawer porta l'avviso allo stesso modo", async () => {
    const h = harness({
      portOwnerDeps: {
        findListener: async () => ({ pid: 444, command: "node" }),
        cwdForPid: async () => "/Users/x/Projects/darkroom",
      },
    });
    const topic = h.addTopic("aaaaaaaa-topic", { projectPath: "/Users/x/Projects/topics-app" });
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "http://localhost:4000/" });
    const body = await resp!.json();

    expect(body.warning).toContain("darkroom");
  });
});

// ---------------------------------------------------------------------------
// «Aperto» deve voler dire VISTO.
//
// Il guasto dell'11/08/2026: contesto browser vivo (compare in
// browser_list_tabs, risponde a browser_status, ha la pagina caricata) e
// NESSUNA pane montata — perché il frame `browser:navigate` era caduto fra i due
// consumatori (il gruppo standalone lo scaricava sul progetto, il progetto lo
// rifiutava perché la topic non era sua). Il ripiego previsto,
// `browser:force-open`, aveva tipo, schema e gestore client ma nessun
// emettitore. E il tool rispondeva «Opened browser pane at …» lo stesso: da
// fuori i due esiti erano indistinguibili.
// ---------------------------------------------------------------------------
describe("open-pane — «visibile» non si dà per scontato", () => {
  test("nessuna pane aggancia il contextId ⇒ ripiego force-open, e la risposta lo DICE", async () => {
    const h = harness({ paneAttached: false });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "Titolo", visible: false, contextId: "t1", media: expect.stringContaining("media/browser/opened/") });
    expect(h.typed("browser:force-open")).toEqual([
      { type: "browser:force-open", contextId: "t1", url: "https://example.com/" },
    ]);
    expect(h.attachChecks).toContain("t1");
  });

  test("il ripiego funziona: la pane si aggancia dopo force-open ⇒ visible", async () => {
    const h = harness({ paneAttached: "dopo-force-open" });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    expect(await resp!.json()).toMatchObject({ visible: true });
    expect(h.typed("browser:force-open")).toHaveLength(1);
  });

  test("pane già agganciata ⇒ nessun force-open (il ripiego non raddoppia i pannelli)", async () => {
    const h = harness();
    h.addTopic("t1");

    await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    expect(h.typed("browser:force-open")).toEqual([]);
  });

  test("dopo un redirect, il force-open porta l'URL FINALE (non quello di partenza)", async () => {
    const h = harness({ paneAttached: false, navigateTo: "https://example.com/finale" });
    h.addTopic("t1");

    await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/inizio" });

    // Una pane forzata carica l'initialUrl e basta (su Tauri il server non la
    // guida via CDP): darle l'URL di partenza la lascerebbe sulla pagina
    // sbagliata mentre il contesto headless è già altrove.
    expect(h.typed("browser:force-open")[0]).toMatchObject({ url: "https://example.com/finale" });
  });

  // -------------------------------------------------------------------------
  // THE PANE STAYS WHITE AND NOBODY RAISES AN ERROR.
  //
  // Card fd64d7a1: a local file was rewritten to `/api/media?path=…` and the
  // webview resolved that reference on its OWN origin, which inside the desktop
  // shell is the asset protocol. No server behind it, no error, `about:blank`.
  // The tool answered "Opened browser pane at ..." and the agent moved on. From
  // the outside there was no way to notice: the native pane records no console
  // and no network. The only witness is the address the view claims to show.
  // -------------------------------------------------------------------------
  test("la view è rimasta su about:blank ⇒ la chat riceve un errore, non un «Opened»", async () => {
    const h = harness({ navigateTo: "about:blank" });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    expect(resp!.status).toBe(502);
    const body = await resp!.json();
    expect(body.error).toContain("never loaded");
    expect(body.url).toBeUndefined();
  });

  test("la scheda di un task sopravvive al bianco, ma la risposta lo dice", async () => {
    const h = harness({ navigateTo: "about:blank" });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

    // 200 because the tab RECORD is the deliverable and it exists; but
    // `visible:false` and the reason spelled out, instead of silence.
    expect(resp!.status).toBe(200);
    const body = await resp!.json();
    expect(body.visible).toBe(false);
    expect(body.warning).toContain("never loaded");
    // The tab points at the requested document, not at the `about:blank` it
    // ended on: a record pointing at nothing cannot even be retried.
    expect(body.url).toBe("https://example.com/");
  });

  test("about:blank chiesto di proposito resta un esito legittimo", async () => {
    const h = harness();
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "about:blank" });

    expect(await resp!.json()).toMatchObject({ url: "about:blank", visible: true });
  });

  test("terminale non renderizzato da nessuna parte: stesso ripiego, stessa risposta onesta", async () => {
    const h = harness({ paneAttached: false });
    h.addTerminal("42");

    const resp = await h.post("/api/sessions/42/browser/open-pane", { url: "https://example.com/" });

    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "", visible: false, contextId: "term-42", media: expect.stringContaining("media/browser/opened/"), note: SURFACE_NOTES["terminal"] });
    expect(h.typed("browser:force-open")[0]).toMatchObject({ contextId: "term-42" });
  });

  test("la scheda di un task NON passa dal ripiego: vive nel drawer, e il suo record è già persistito", async () => {
    const h = harness({ paneAttached: false });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });

    // Forzare una pane standalone qui SPOSTEREBBE la tab fuori dal task, che è
    // il posto in cui il reviewer la cerca.
    expect(h.typed("browser:force-open")).toEqual([]);
    // `visible:false` is the HONEST answer: the drawer is closed, the
    // navigation still went to the headless context (where observe/act land),
    // but nobody is watching it and the caller knows.
    expect(await resp!.json()).toEqual({ url: "https://example.com/", title: "", visible: false, contextId: "task-12345678-aaaaaaaaa", media: expect.stringContaining("media/browser/opened/"), note: SURFACE_NOTES["card"] });
    expect(h.navigations).toEqual([{ contextId: "task-12345678-aaaaaaaaa", url: "https://example.com/" }]);
  });
});

// ---------------------------------------------------------------------------
// close-pane: chi decide quale pannello muore.
// ---------------------------------------------------------------------------
describe("close-pane", () => {
  test("un contextId esplicito vince sulla topic, e il contesto headless viene distrutto", async () => {
    const h = harness();
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/close-pane", { contextId: "ctx-di-un-altro" });

    expect(await resp!.json()).toEqual({ ok: true, contextId: "ctx-di-un-altro" });
    expect(h.typed("browser:close-pane")).toEqual([{ type: "browser:close-pane", contextId: "ctx-di-un-altro", closeSheet: true, hostTopicId: "t1" }]);
    expect(h.destroyed).toEqual(["ctx-di-un-altro"]);
  });

  test("senza contextId ripiega su topic → terminale, e 404 se non resta niente", async () => {
    const h = harness();
    h.addTopic("t1");
    h.addTerminal("42");

    expect(await (await h.post("/api/topics/t1/browser/close-pane"))!.json()).toMatchObject({ contextId: "t1" });
    expect(await (await h.post("/api/sessions/42/browser/close-pane"))!.json()).toMatchObject({ contextId: "term-42" });

    const orfana = await h.post("/api/sessions/fantasma/browser/close-pane");
    expect(orfana!.status).toBe(404);
  });

  test("un pannello nativo senza contesto headless si chiude lo stesso", async () => {
    // Caso normale su Tauri: la pane è una WKWebView, non c'è nessun contesto
    // Playwright da distruggere e `destroyContext` esplode. La chiusura è
    // client-originated: il broadcast è la cosa che conta, la distruzione è
    // best-effort e non deve trasformare un successo in un 500.
    const h = harness({ destroyThrows: true });
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/close-pane");

    expect(resp!.status).toBe(200);
    expect(h.typed("browser:close-pane")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// I cancelli delle rotte sensibili.
// ---------------------------------------------------------------------------
describe("cancello del token — le quattro rotte che leggono o espongono roba altrui", () => {
  const sensibili = [
    "/api/topics/t1/browser/import-chrome",
    "/api/topics/t1/browser/eval",
    "/api/topics/t1/browser/list-tabs",
    "/api/topics/t1/browser/focus-pane",
  ];

  test("token sbagliato o assente ⇒ 401", async () => {
    const h = harness();
    h.addTopic("t1");
    for (const path of sensibili) {
      expect((await h.post(path, {}, {}))!.status).toBe(401);
      expect((await h.post(path, {}, { "x-daemon-token": "e".repeat(64) }))!.status).toBe(401);
      // The old gateway header no longer opens anything, even with the right value.
      expect((await h.post(path, {}, { "x-gateway-token": TOKEN }))!.status).toBe(401);
    }
  });

  test("server SENZA token del demone ⇒ 401 comunque, non un cancello aperto", async () => {
    rmSync(join(tokenHome, "daemon-state.json"));
    const h = harness();
    h.addTopic("t1");
    for (const path of sensibili) {
      expect((await h.post(path, {}, { "x-daemon-token": "" }))!.status).toBe(401);
    }
  });

  test("token buono ma build senza browser ⇒ 503", async () => {
    const h = harness({ noService: true });
    h.addTopic("t1");
    for (const path of sensibili) {
      expect((await h.post(path))!.status).toBe(503);
    }
  });

  // The MCP bridge sends the daemon token: it is re-read from TOPICS_HOME on
  // every call.
  test("daemon token from TOPICS_HOME opens the gate; a wrong one does not", async () => {
    const home = mkdtempSync(join(tmpdir(), "browser-bridge-daemon-"));
    const savedHome = process.env.TOPICS_HOME;
    const daemon = "d".repeat(64);
    writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: daemon, startedAt: "x" }));
    process.env.TOPICS_HOME = home;
    try {
      const h = harness({ noService: true });
      h.addTopic("t1");
      for (const path of sensibili) {
        expect((await h.post(path, {}, { "x-daemon-token": daemon }))!.status).toBe(503);
        expect((await h.post(path, {}, { "x-daemon-token": "e".repeat(64) }))!.status).toBe(401);
      }
    } finally {
      if (savedHome === undefined) delete process.env.TOPICS_HOME;
      else process.env.TOPICS_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// L'override di contextId: guidare una scheda che non è la tua.
// ---------------------------------------------------------------------------
describe("override del contextId — «manage any tab»", () => {
  test("un contextId vivo scavalca quello della sessione", async () => {
    const h = harness();
    h.addTopic("t1");
    h.contexts.push({ id: "altra-scheda", url: "https://altrove", title: "Altrove" });

    const resp = await h.post("/api/topics/t1/browser/eval", { expression: "1+1", contextId: "altra-scheda" });

    expect(resp!.status).toBe(200);
    expect(h.dispatchedOn).toEqual(["altra-scheda"]);
    expect(h.evaluations).toEqual([{ contextId: "altra-scheda", expression: "1+1" }]);
  });

  test("un contextId MORTO ⇒ 404 con l'elenco di quelli vivi, e nessun contesto fantasma creato", async () => {
    const h = harness();
    h.addTopic("t1");
    h.contexts.push({ id: "viva" });

    const resp = await h.post("/api/topics/t1/browser/eval", { expression: "1+1", contextId: "morta" });

    expect(resp!.status).toBe(404);
    const { error } = await resp!.json();
    expect(error).toContain("morta");
    expect(error).toContain("viva");
    // Il punto: senza validazione `getOrCreateContext` avrebbe creato un
    // contesto headless nuovo su un id inventato.
    expect(h.dispatchedOn).toEqual([]);
  });

  test("focus-pane valida l'override allo stesso modo (mettere a fuoco una pane morta non vuol dire niente)", async () => {
    const h = harness();
    h.addTopic("t1");

    const resp = await h.post("/api/topics/t1/browser/focus-pane", { contextId: "morta" });

    expect(resp!.status).toBe(404);
    expect(h.typed("browser:focus-pane")).toEqual([]);
  });

  test("senza pannello proprio E senza override ⇒ 404 che indica browser_list_tabs", async () => {
    const h = harness();

    const resp = await h.post("/api/sessions/fantasma/browser/eval", { expression: "1+1" });

    expect(resp!.status).toBe(404);
    expect((await resp!.json()).error).toContain("browser_list_tabs");
  });
});

// ---------------------------------------------------------------------------
// list-tabs e la proiezione del blocco generico.
// ---------------------------------------------------------------------------
describe("list-tabs — l'inventario, e di chi è ciascuna scheda", () => {
  test("elenca TUTTE le schede vive e marca la propria", async () => {
    const h = harness();
    h.addTopic("t1");
    h.addTerminal("42");
    h.taskOfPrefix.set("12345678", { text: "Sistema il ponte" });
    h.contexts.push({ id: "t1", url: "https://uno", title: "Uno" });
    h.contexts.push({ id: "term-42", url: "https://due", title: "Due" });
    h.contexts.push({ id: "task-12345678-aaaaaaaa", url: "https://tre", title: "Tre" });

    const resp = await h.post("/api/sessions/42/browser/list-tabs");
    const { tabs } = await resp!.json();

    expect(tabs.map((t: { contextId: string }) => t.contextId)).toEqual([
      "term-42",              // la propria va in cima
      "t1",                   // poi le topic
      "task-12345678-aaaaaaaa",
    ]);
    expect(tabs[0]).toMatchObject({ isOwn: true, kind: "terminal", url: "https://due", label: "Terminal 42 · tmp" });
    expect(tabs[1]).toMatchObject({ isOwn: false, kind: "topic", label: "Topic t1" });
    // L'etichetta del task arriva dal `contextId`, non da una colonna: è la
    // seconda lettura sui task che il ponte si fa iniettare.
    expect(tabs[2].label).toContain("Sistema il ponte");
  });

  test("un chiamante SENZA pannello proprio elenca lo stesso (nessun 404)", async () => {
    const h = harness();
    h.contexts.push({ id: "una-scheda", url: "https://x" });

    const resp = await h.post("/api/sessions/fantasma/browser/list-tabs");

    expect(resp!.status).toBe(200);
    const { tabs } = await resp!.json();
    expect(tabs).toHaveLength(1);
    expect(tabs[0].isOwn).toBe(false);
  });
});

describe("il blocco generico :tool non ingoia le rotte degli altri", () => {
  test("un endpoint che non è nella mappa dei tool ⇒ il router passa la mano (null)", async () => {
    const h = harness();
    h.addTopic("t1");

    // Se questo tornasse una Response, ogni rotta `…/browser/<qualcosa>` futura
    // verrebbe intercettata qui invece che dal suo blocco.
    expect(await h.post("/api/topics/t1/browser/inventata")).toBeNull();
  });

  test("una rotta fuori dal ponte non viene toccata", async () => {
    const h = harness();
    expect(await h.post("/api/topics/t1/system-message", { content: "ciao" })).toBeNull();
  });
});

/**
 * LOGIN GIÀ INIETTATO — la metà di andata.
 *
 * L'agente entra una volta in una pagina protetta e chiama `browser_save_state`.
 * Perché il reviewer che apre quella tab dopo NON trovi il muro del login,
 * l'handle va legato alla TAB (`task-tab-persist`), non alla sessione: il turno
 * dell'agente finisce, la tab resta. Qui si prova solo la decisione del ponte —
 * chi viene legato, con quale handle, e quando NON legare niente.
 */
describe("save_state — l'handle finisce sulla tab del task", () => {
  let savedDataDir: string | undefined;
  let tmpDir = "";

  beforeEach(() => {
    // Lo store degli stati è un vero file su disco: lo dirotto in un tmp, così
    // il test non tocca la cartella dati vera né lo store dell'utente.
    savedDataDir = process.env.DATA_DIR;
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-state-"));
    process.env.DATA_DIR = tmpDir;
  });
  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const STATE = { cookies: [{ name: "sid", value: "x" }], origins: [] };

  test("salvataggio riuscito su una tab del task ⇒ l'handle viene legato a QUELLA tab", async () => {
    const h = harness({ storageState: STATE });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/", name: "App" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/save-state", { handle: "app-login" });

    expect(resp!.status).toBe(200);
    expect(h.loginAttached).toEqual([{ contextId: "task-12345678-napp", handle: "app-login" }]);
  });

  test("l'handle registrato è quello NORMALIZZATO, non la stringa grezza", async () => {
    const h = harness({ storageState: STATE });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/" });

    await h.post("/api/topics/aaaaaaaa-topic/browser/save-state", { handle: "App Login!" });

    // È il NOME DEL FILE che il tool ha scritto: registrarne un altro farebbe
    // fallire in silenzio il `browser_load_state` della riapertura.
    expect(h.loginAttached).toEqual([{ contextId: "task-12345678-aaaaaaaaa", handle: "App_Login_" }]);
  });

  test("un salvataggio FALLITO non lega niente", async () => {
    // Nessuno `storageState` ⇒ l'export esplode ⇒ il tool risponde `{error}`.
    const h = harness();
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/" });

    const resp = await h.post("/api/topics/aaaaaaaa-topic/browser/save-state", { handle: "app-login" });

    expect(resp!.status).toBe(502);
    // Legare un handle che non esiste su disco darebbe una tab che promette un
    // login e poi atterra sul muro comunque.
    expect(h.loginAttached).toEqual([]);
  });

  test("gli altri tool non legano niente", async () => {
    const h = harness({ storageState: STATE });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });
    await h.post("/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://app.test/" });

    await h.post("/api/topics/aaaaaaaa-topic/browser/eval", { expression: "1+1" });

    expect(h.loginAttached).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// read-screen RIGHT AFTER open-pane: the sequence the logs failed 26 times out
// of 26 (card 7bbefd9e). The 502 came back in 1.6s, well before any timeout,
// and all it said was "gateway" about a pane that was alive.
// ---------------------------------------------------------------------------
describe("read-screen subito dopo open-pane", () => {
  const realFetch = globalThis.fetch;
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env.MOONDREAM_API_KEY;
    process.env.MOONDREAM_API_KEY = "test-key";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.MOONDREAM_API_KEY;
    else process.env.MOONDREAM_API_KEY = savedKey;
  });

  function stubVision(status: number, body: string): void {
    globalThis.fetch = (async () =>
      new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  }

  test("apri e leggi nello stesso respiro: 200 con la descrizione della pagina", async () => {
    stubVision(200, JSON.stringify({ caption: "una pagina di login" }));
    const h = harness();
    h.addTopic("t1");

    const open = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });
    // No wait in between: this is the case that failed in production.
    const read = await h.post("/api/topics/t1/browser/read-screen", {});

    expect(open!.status).toBe(200);
    expect(read!.status).toBe(200);
    expect(await read!.json()).toEqual({ vision: "una pagina di login" });
  });

  test("chiave rifiutata: il corpo del 502 dice cos'è e cosa usare al posto suo", async () => {
    stubVision(401, JSON.stringify({ error: "Unauthorized" }));
    const h = harness();
    h.addTopic("t1");
    await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

    const read = await h.post("/api/topics/t1/browser/read-screen", {});

    expect(read!.status).toBe(502);
    const { error } = (await read!.json()) as { error: string };
    // "Bad Gateway" about a live pane sends the agent hunting the server. The
    // body has to name the cause (the key), say that retrying is pointless, and
    // point at the tools that do work meanwhile.
    expect(error).toContain("MOONDREAM_API_KEY");
    expect(error).toContain("not a transient one");
    expect(error).toContain("browser_get_text");
  });
});

// ---------------------------------------------------------------------------
// An agent's page op on a topic with no pane opens the mini browser first.
// Pane-less ops drove a headless phantom while the user saw no panel; the
// bridge now runs the chat-branch opening BEFORE the tool. @covers BROWSER-CHAT-04
// ---------------------------------------------------------------------------
describe("own-topic page op with no pane — the mini browser opens first", () => {
  let savedHome: string | undefined;
  let shotHome = "";
  beforeEach(() => { // screenshots land on disk: keep them out of ~/.topics
    savedHome = process.env.TOPICS_HOME;
    shotHome = mkdtempSync(join(tmpdir(), "bridge-shots-"));
    // The same home also carries the daemon token, or the routes answer 401.
    writeFileSync(join(shotHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
    process.env.TOPICS_HOME = shotHome;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.TOPICS_HOME;
    else process.env.TOPICS_HOME = savedHome;
    rmSync(shotHome, { recursive: true, force: true });
  });
  const lastUrl = (h: ReturnType<typeof harness>) =>
    h.addTopic("t1", { browserState: { url: "https://example.com/last", contextId: "t1", lastActiveAt: 1 } });

  test("screenshot with persisted url and no pane announces BEFORE dispatching", async () => {
    const h = harness({ paneAttached: false });
    lastUrl(h);
    const resp = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(resp!.status).toBe(200);
    expect(((await resp!.json()) as { bytes: number }).bytes).toBeGreaterThan(0);
    expect(h.broadcasts[0]).toMatchObject({ type: "browser:navigate", topicId: "t1", contextId: "t1", url: "https://example.com/last" });
    expect(h.navigations[0]).toEqual({ contextId: "t1", url: "https://example.com/last" });
    expect(h.navigatedTopics.has("t1")).toBe(true);
  });

  test("pane already attached → no announce, tool still runs", async () => {
    const h = harness();
    lastUrl(h);
    const resp = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(resp!.status).toBe(200);
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.navigations).toEqual([]);
  });

  test("contextId override → no announce on the caller's topic", async () => {
    const h = harness({ paneAttached: false });
    lastUrl(h);
    h.contexts.push({ id: "altra-scheda", url: "https://altrove", title: "Altrove" });
    const resp = await h.post("/api/topics/t1/browser/eval", { expression: "1+1", contextId: "altra-scheda" });
    expect(resp!.status).toBe(200);
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.evaluations).toEqual([{ contextId: "altra-scheda", expression: "1+1" }]);
  });

  test("no persisted url → no announce, tool still dispatched", async () => {
    const h = harness({ paneAttached: false });
    h.addTopic("t1");
    const resp = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(resp!.status).toBe(200);
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.navigations).toEqual([]);
  });

  test("browser_status never mounts a pane", async () => {
    const h = harness({ paneAttached: false });
    lastUrl(h);
    await h.post("/api/topics/t1/browser/status", {});
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.navigations).toEqual([]);
  });

  test("terminal session driving its own pane → no topic announce", async () => {
    const h = harness({ paneAttached: false });
    h.addTerminal("42");
    const resp = await h.post("/api/sessions/42/browser/eval", { expression: "1+1" });
    expect(resp!.status).toBe(200);
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.evaluations).toEqual([{ contextId: "term-42", expression: "1+1" }]);
  });

  test("task topic with no pane → NO announce, tool still dispatched", async () => {
    const h = harness({ paneAttached: false });
    h.addTopic("t1", { browserState: { url: "https://example.com/last", contextId: "t1", lastActiveAt: 1 } });
    h.taskOfTopic.set("t1", { id: "12345678-task" });
    const resp = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(resp!.status).toBe(200);
    expect(((await resp!.json()) as { bytes: number }).bytes).toBeGreaterThan(0);
    expect(h.typed("browser:navigate")).toEqual([]);
    expect(h.navigations).toEqual([]);
  });

  test("live context moved elsewhere → the announce carries the LIVE url, not the persisted one", async () => {
    const h = harness({ paneAttached: false, liveUrls: { t1: "https://example.com/altrove" } });
    h.addTopic("t1", { browserState: { url: "https://example.com/vecchio", contextId: "t1", lastActiveAt: 1 } });
    const resp = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(resp!.status).toBe(200);
    expect(h.broadcasts[0]).toMatchObject({ type: "browser:navigate", topicId: "t1", contextId: "t1", url: "https://example.com/altrove" });
    // Announced, not loaded again: a reload would take a half typed form with it.
    expect(h.navigations).toEqual([]);
  });

  /** @covers NATDEL-07 */
  test("a native page at rest → asked back and left alone: no announce, no navigation, same text", async () => {
    // The real background host: the page had its turn, rests with a half filled
    // field and no socket, and the next command of the agent reaches the route.
    const contextId = "t-rest";
    let typed = "";
    const at = { url: "https://example.com/form" };
    const pages = createBackgroundPages({
      registry: nativeDelegateRegistry,
      link: {
        connected: () => true,
        onClosed: () => {},
        send(order) {
          if (order.op !== "host") return true;
          nativeDelegateRegistry.register(contextId, (m) => {
            const op = m as { opId: string; tool: string; args: { url?: string } };
            if (op.tool === "browser_open") { at.url = String(op.args.url); typed = ""; }
            queueMicrotask(() => nativeDelegateRegistry.resolveOp({ opId: op.opId, result: { url: at.url, typed } }, "app"));
          }, "app");
          return true;
        },
      },
      isBackground: () => true,
      urlFor: () => at.url,
      agentOf: () => null,
      chatOf: () => ({ windowTopicId: contextId, sessionKey: "s-rest" }),
      hasPane: () => false,
      isWorking: () => true,
      restMaxMs: 60_000,
      waitMs: 200,
      pollMs: 1,
    });
    setBackgroundPages(pages);
    try {
      await pages.ensure(contextId);
      typed = "half a sentence";
      pages.restSession("s-rest");
      const h = harness({ paneAttached: false });
      h.addTopic(contextId, { browserState: { url: "https://example.com/yesterday", contextId, lastActiveAt: 1 } });
      const resp = await h.post(`/api/topics/${contextId}/browser/eval`, { expression: "1+1" });
      expect(await resp!.json()).toMatchObject({ url: "https://example.com/form", typed: "half a sentence" });
      expect(h.typed("browser:navigate")).toEqual([]);
    } finally {
      pages.release(contextId);
      setBackgroundPages(null);
      nativeDelegateRegistry.unregister(contextId);
    }
  });

  test("no pane attaching → the second op in the window dispatches headless, no second opening", async () => {
    const h = harness({ paneAttached: false });
    lastUrl(h);
    const first = await h.post("/api/topics/t1/browser/screenshot", {});
    const second = await h.post("/api/topics/t1/browser/screenshot", {});
    expect(first!.status).toBe(200);
    expect(second!.status).toBe(200);
    expect(h.typed("browser:navigate")).toHaveLength(1);
    expect(h.navigations).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// A 5xx from the bridge must say WHY on the server log. A WKWebView timeout and
// a real bug answer the same status, so without the reason in the log nobody
// can tell them apart.
describe("5xx del bridge — il motivo finisce nel log", () => {
  test("eval che fallisce (delegato rigetta 'eval timeout'): 502 come prima, e una riga di warn con tool, contextId e motivo", async () => {
    const h = harness({ evalRejects: "eval timeout" });
    h.addTopic("t1");
    h.contexts.push({ id: "altra-scheda" });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const resp = await h.post("/api/topics/t1/browser/eval", { expression: "1+1", contextId: "altra-scheda" });

      expect(resp!.status).toBe(502);
      expect((await resp!.json()).error).toContain("eval timeout");
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines).toHaveLength(1);
      // Whole line shape: timestamp, real dispatcher tool name, contextId, status, reason.
      expect(lines[0]).toMatch(/^\[browser-bridge\] \S+ browser_eval altra-scheda -> 502: browser_eval failed: eval timeout$/);
    } finally {
      warn.mockRestore();
    }
  });

  test("list-tabs con l'inventario che esplode: 500 come prima, e una riga di warn con tool e motivo", async () => {
    const h = harness({ listContextsThrows: "inventario illeggibile" });
    h.addTopic("t1");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const resp = await h.post("/api/topics/t1/browser/list-tabs");

      expect(resp!.status).toBe(500);
      expect((await resp!.json()).error).toContain("inventario illeggibile");
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/ browser_list_tabs t1 -> 500: /);
      expect(lines[0]).toContain("inventario illeggibile");
    } finally {
      warn.mockRestore();
    }
  });

  test("open-pane con navigazione fallita (chat, 5xx): una riga di warn con il motivo che il corpo della risposta riporta", async () => {
    const h = harness({ navigateThrows: true });
    h.addTopic("t1");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const resp = await h.post("/api/topics/t1/browser/open-pane", { url: "https://example.com/" });

      expect(resp!.status).toBeGreaterThanOrEqual(500);
      expect(resp!.status).toBeLessThan(600);
      const { error } = (await resp!.json()) as { error: string };
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("t1");
      expect(lines[0]).toContain(error);
    } finally {
      warn.mockRestore();
    }
  });

  test("la riga è una sola, con l'ora ISO, e il motivo è la sua prima riga tagliata a 500 caratteri", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      warnBridgeServerError("browser_eval", "c1", 502, new Error(`first line\r\nPAGE-DATA second line\n${"x".repeat(10)}`));
      warnBridgeServerError("browser_eval", "c1", 502, "y".repeat(700));
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines).toEqual([
        expect.stringMatching(/^\[browser-bridge\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z browser_eval c1 -> 502: first line$/),
        expect.stringMatching(new RegExp(`-> 502: y{500}$`)),
      ]);
      for (const l of lines) expect(l).not.toContain("\n");
    } finally {
      warn.mockRestore();
    }
  });

  test("il motivo è la prima riga NON vuota, ripulito da ANSI e da U+2028/U+2029, e il taglio a 500 non spezza una coppia surrogata", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      warnBridgeServerError("browser_eval", "c1", 502, new Error("\n  \nthe real reason\nPAGE-DATA"));
      warnBridgeServerError("browser_eval", "c1", 502, new Error(""));
      warnBridgeServerError("browser_eval", "c1", 502, new TypeError("\n"));
      warnBridgeServerError("browser_eval", "c1", 502, "\x1b[31mred\x1b[0m text\x1b]0;title\x07");
      warnBridgeServerError("browser_eval", "c1", 502, "first\u2028PAGE-DATA\u2029more");
      warnBridgeServerError("browser_eval", "c1", 502, `${"y".repeat(499)}\u{1F600}z`);
      warnBridgeServerError("browser_open", "c1", 502, "");
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      const reasons = lines.map((l) => l.replace(/^\[browser-bridge\] \S+ \S+ \S+ -> \d+: /, ""));
      expect(reasons).toEqual([
        "the real reason",
        // Nothing in the message: the error's name, never an empty reason.
        "Error",
        "TypeError",
        "red text",
        // A line separator ends the line like \n does: what follows is page data.
        "first",
        // 499 units plus a whole emoji would be 501: the pair is dropped, not halved.
        "y".repeat(499),
        "(empty)",
      ]);
      for (const l of lines) {
        for (const ch of ["\n", "\r", "\u2028", "\u2029", "\x1b", "\x07"]) expect(l).not.toContain(ch);
        expect(l).not.toMatch(/[\uD800-\uDBFF]$/);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("nessun ESC né controllo C1 arriva a stderr: OSC chiuso da ST, APC, DCS, C1 a 8 bit, ESC isolato; U+0085 chiude la riga, i caratteri invisibili spariscono", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reasons = [
        "\x1b]0;title\x1b\\after",
        new Error("x\x1b_"),
        "a\x1b_Gf=1;AAAA\x1b\\b",
        "a\x1bPq#0\x1b\\b",
        "a\x9d0;t\x9cb",
        "a\x9b31mb",
        "a\x1b(Bb\x1b7",
        "reason\x1b",
        "x\x1b]0;never closed",
        "first\x85PAGE-DATA",
        "first\rPAGE-DATA",
        "first\vPAGE-DATA",
        "first\fPAGE-DATA",
        "\x9dmojibake\nthe real reason",
        "​\nreal",
        "a‮b⁦c",
      ];
      for (const r of reasons) warnBridgeServerError("browser_eval", "c1", 502, r);
      const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines.map((l) => l.replace(/^\[browser-bridge\] \S+ \S+ \S+ -> \d+: /, ""))).toEqual([
        "after", "x", "ab", "ab", "ab", "ab", "ab", "reason", "x",
        // U+0085, a lone CR, VT and FF end the line like \n does: what follows is page data.
        "first", "first", "first", "first",
        // A control string never closed ends at the line end: a lone C1 byte
        // (mojibake) does not swallow the reason on the next line.
        "the real reason",
        // A line of format characters only (ZWSP here) is empty, not the reason.
        "real",
        // BiDi controls would reorder the log line on screen.
        "abc",
      ]);
      // eslint-disable-next-line no-control-regex -- the control bytes are what the line must not carry
      for (const l of lines) expect(l).not.toMatch(/[\x00-\x1f\x7f-\x9f\p{Cf}]/u);
    } finally {
      warn.mockRestore();
    }
  });

  test("un motivo costruito per il backtracking non blocca l'event loop e non lascia l'ESC nella riga", () => {
    // The page writes the eval error message: a regex with overlapping
    // quantifiers took ~600 ms per call on this input and still left the ESC.
    const crafted = ("\x1b" + ";".repeat(10_000)).repeat(20);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const started = performance.now();
      warnBridgeServerError("browser_eval", "c1", 502, new Error(crafted));
      const elapsed = performance.now() - started;
      const line = warn.mock.calls.map((args) => args.map(String).join(" "))[0];
      expect(line).not.toContain("\x1b");
      expect(line).toMatch(/ -> 502: ;{500}$/);
      expect(elapsed).toBeLessThan(150);
    } finally {
      warn.mockRestore();
    }
  });

  // The warn lines of one request, with the response: the helper below keeps
  // each case to its setup and its expectation.
  async function warnsOf(h: ReturnType<typeof harness>, path: string, body?: unknown) {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const resp = await h.post(path, body);
      const json = (await resp!.json()) as { error?: string };
      return { status: resp!.status, error: json.error ?? "", lines: warn.mock.calls.map((args) => args.map(String).join(" ")) };
    } finally {
      warn.mockRestore();
    }
  }

  test("open-pane con la pane rimasta bianca (chat, 502): una riga di warn con il motivo", async () => {
    const h = harness({ navigateTo: "about:blank" });
    h.addTopic("t1");
    const r = await warnsOf(h, "/api/topics/t1/browser/open-pane", { url: "https://example.com/" });
    expect(r.status).toBe(502);
    expect(r.lines).toEqual([expect.stringMatching(/^\[browser-bridge\] \S+ browser_open t1 -> 502: /)]);
    expect(r.lines[0]).toContain(r.error);
  });

  test("open-pane accanto a un terminale con la navigazione che esplode: una riga di warn", async () => {
    const h = harness({ navigateThrows: true });
    h.addTerminal("42");
    const r = await warnsOf(h, "/api/sessions/42/browser/open-pane", { url: "https://example.com/" });
    expect(r.status).toBe(500);
    expect(r.lines).toEqual([expect.stringMatching(/ browser_open term-42 -> 500: niente browser headless$/)]);
  });

  test("open-pane della scheda di un task: la risposta è 200 e il log resta muto", async () => {
    const h = harness({ navigateThrows: true });
    const topic = h.addTopic("aaaaaaaa-topic");
    h.taskOfTopic.set(topic.id, { id: "12345678-task" });
    const r = await warnsOf(h, "/api/topics/aaaaaaaa-topic/browser/open-pane", { url: "https://example.com/" });
    expect(r.status).toBe(200);
    expect(r.lines).toEqual([]);
  });

  // The auto-open before a page op shares the open-pane sequence, and its
  // failures stay silent on purpose (browser-auto-open.ts): the page op runs
  // headless and its own answer is the one that counts.
  test("auto-open fallito prima di un eval che risponde 200: nessuna riga di warn", async () => {
    const h = harness({ paneAttached: false, navigateThrows: true });
    h.addTopic("t1", { browserState: { url: "https://example.com/last", contextId: "t1", lastActiveAt: 1 } });
    const r = await warnsOf(h, "/api/topics/t1/browser/eval", { expression: "1+1" });
    expect(r.status).toBe(200);
    expect(h.navigations.length).toBeGreaterThan(0);
    expect(r.lines).toEqual([]);
  });

  test("auto-open su una pane rimasta bianca prima di un eval che risponde 200: nessuna riga di warn", async () => {
    const h = harness({ paneAttached: false, navigateTo: "about:blank" });
    h.addTopic("t1", { browserState: { url: "https://example.com/last", contextId: "t1", lastActiveAt: 1 } });
    const r = await warnsOf(h, "/api/topics/t1/browser/eval", { expression: "1+1" });
    expect(r.status).toBe(200);
    expect(r.lines).toEqual([]);
  });

  test("auto-open fallito e poi eval fallito: una riga sola, quella dell'eval", async () => {
    const h = harness({ paneAttached: false, navigateThrows: true, evalRejects: "eval timeout" });
    h.addTopic("t1", { browserState: { url: "https://example.com/last", contextId: "t1", lastActiveAt: 1 } });
    const r = await warnsOf(h, "/api/topics/t1/browser/eval", { expression: "1+1" });
    expect(r.status).toBe(502);
    expect(r.lines).toEqual([expect.stringMatching(/ browser_eval t1 -> 502: browser_eval failed: eval timeout$/)]);
  });

  test("tool che lancia prima di arrivare all'handler (URL rifiutato, 500): una riga di warn", async () => {
    const h = harness();
    h.addTopic("t1");
    const r = await warnsOf(h, "/api/topics/t1/browser/verify", { url: "javascript:alert(1)" });
    expect(r.status).toBe(500);
    expect(r.lines).toEqual([expect.stringMatching(/ browser_verify t1 -> 500: .*"javascript:" is not allowed/)]);
  });

  test("import-chrome: il 502 dell'handler e il 500 di un argomento mancante lasciano ciascuno una riga", async () => {
    const h = harness();
    h.addTopic("t1");
    const refused = await warnsOf(h, "/api/topics/t1/browser/import-chrome", { domains: ["example.com"] });
    expect(refused.status).toBe(502);
    expect(refused.lines).toEqual([expect.stringMatching(/ browser_import_chrome t1 -> 502: browser_import_chrome requires the Topics native browser/)]);
    const thrown = await warnsOf(h, "/api/topics/t1/browser/import-chrome", { domains: [] });
    expect(thrown.status).toBe(500);
    expect(thrown.lines).toEqual([expect.stringMatching(/ browser_import_chrome t1 -> 500: browser_import_chrome: "domains" \(non-empty array\) is required/)]);
  });

  // The log line is written inside the catch that sends the 500: if building
  // it throws, the throw leaves the catch and the answer never goes out.
  test("list-tabs con un Error senza messaggio e col nome non stringa: il 500 esce comunque, con la sua riga di warn", async () => {
    const h = harness({ listContextsThrows: Object.assign(new Error(""), { name: 42 }) });
    h.addTopic("t1");
    const r = await warnsOf(h, "/api/topics/t1/browser/list-tabs");
    expect(r.status).toBe(500);
    expect(r.error).toBe("");
    expect(r.lines).toEqual([expect.stringMatching(/^\[browser-bridge\] \S+ browser_list_tabs t1 -> 500: 42$/)]);
  });

  /** `error` whose `key` field is a getter that throws, as a page-made error can be. */
  function withThrowingGetter(error: Error, key: "message" | "name"): Error {
    return Object.defineProperty(error, key, { get(): never { throw new Error("getter"); } });
  }

  test("qualunque motivo, la riga si scrive: Error con messaggio o nome non stringa, toString che lancia, Proxy revocato, Symbol, null, undefined", () => {
    const throwingText = { toString(): string { throw new Error("no text"); } };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const reasons: unknown[] = [
      Object.assign(new Error(""), { name: 42 }),
      Object.assign(new Error("replaced"), { message: 7 }),
      Object.assign(new RangeError(""), { message: throwingText }),
      Object.assign(new Error(""), { name: throwingText }),
      Object.assign(new TypeError("replaced"), { message: undefined }),
      Object.assign(new Error("replaced"), { message: null }),
      withThrowingGetter(new TypeError(""), "message"),
      withThrowingGetter(new Error(""), "name"),
      throwingText,
      revoked.proxy,
      Symbol("page"),
      null,
      undefined,
    ];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // One outcome per reason, so a red run names every reason that throws.
      const outcomes = reasons.map((reason) => {
        warn.mockClear();
        try {
          warnBridgeServerError("browser_eval", "c1", 502, reason);
        } catch (err) {
          return `threw: ${err instanceof Error ? err.message : "?"}`;
        }
        const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
        return lines.length === 1 ? lines[0].replace(/^\[browser-bridge\] \S+ browser_eval c1 -> 502: /, "") : `${lines.length} lines`;
      });
      expect(outcomes).toEqual([
        // Every field goes through String(), as a non-Error reason always did.
        "42",
        "7",
        // A message that cannot become text falls back to the name, like an empty one.
        "RangeError",
        "Error",
        // So does a message that is not there (null, undefined) or a getter that throws.
        "TypeError",
        "Error",
        "TypeError",
        "Error",
        // A reason with no text at all says so, instead of claiming it was empty.
        "(unprintable)",
        "(unprintable)",
        "Symbol(page)",
        "null",
        "undefined",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  // The fallback to the error's name only works when the log gets the error
  // itself: given `e.message`, an Error with nothing in it logs "(empty)".
  test("blocco generico: un TypeError senza messaggio lanciato dal dispatch logga il nome dell'errore, il corpo resta il messaggio", async () => {
    const h = harness({ dispatchThrows: new TypeError("") });
    h.addTerminal("42");
    const r = await warnsOf(h, "/api/sessions/42/browser/eval", { expression: "1+1" });
    expect(r.status).toBe(500);
    expect(r.error).toBe("");
    expect(r.lines).toEqual([expect.stringMatching(/ browser_eval term-42 -> 500: TypeError$/)]);
  });

  test("open-pane accanto a un terminale: un TypeError senza messaggio dalla navigazione logga il nome dell'errore, il corpo resta il messaggio", async () => {
    const h = harness({ navigateThrows: new TypeError("") });
    h.addTerminal("42");
    const r = await warnsOf(h, "/api/sessions/42/browser/open-pane", { url: "https://example.com/" });
    expect(r.status).toBe(500);
    expect(r.error).toBe("");
    expect(r.lines).toEqual([expect.stringMatching(/ browser_open term-42 -> 500: TypeError$/)]);
  });

  // The body is built in the same catch as the log line: a reason whose text
  // throws there (or that JSON cannot serialize) leaves no answer either.
  const unanswerable: Array<{ label: string; make: () => unknown; error: string; line: string }> = [
    { label: "un oggetto senza prototipo", make: () => Object.create(null), error: "(unprintable)", line: "(unprintable)" },
    { label: "un Proxy revocato", make: () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; }, error: "(unprintable)", line: "(unprintable)" },
    { label: "un Error col messaggio BigInt", make: () => Object.assign(new Error(""), { message: 10n }), error: "10", line: "10" },
    { label: "un TypeError col getter del messaggio che lancia", make: () => withThrowingGetter(new TypeError(""), "message"), error: "", line: "TypeError" },
  ];
  const routes: Array<{ tool: string; ctx: string; path: string; body?: unknown; throwsOn: "listContextsThrows" | "dispatchThrows" | "navigateThrows"; setup: (h: ReturnType<typeof harness>) => void }> = [
    { tool: "browser_list_tabs", ctx: "t1", path: "/api/topics/t1/browser/list-tabs", throwsOn: "listContextsThrows", setup: (h) => { h.addTopic("t1"); } },
    { tool: "browser_eval", ctx: "term-42", path: "/api/sessions/42/browser/eval", body: { expression: "1+1" }, throwsOn: "dispatchThrows", setup: (h) => { h.addTerminal("42"); } },
    { tool: "browser_import_chrome", ctx: "t1", path: "/api/topics/t1/browser/import-chrome", body: { domains: ["example.com"] }, throwsOn: "dispatchThrows", setup: (h) => { h.addTopic("t1"); } },
    { tool: "browser_open", ctx: "term-42", path: "/api/sessions/42/browser/open-pane", body: { url: "https://example.com/" }, throwsOn: "navigateThrows", setup: (h) => { h.addTerminal("42"); } },
  ];
  for (const route of routes) {
    for (const reason of unanswerable) {
      test(`${route.tool} con ${reason.label}: il 500 esce, col testo nel corpo e una riga di warn`, async () => {
        const h = harness({ [route.throwsOn]: reason.make() });
        route.setup(h);
        const r = await warnsOf(h, route.path, route.body);
        expect(r.status).toBe(500);
        expect(r.error).toBe(reason.error);
        expect(r.lines.map((line) => line.replace(/^\[browser-bridge\] \S+ /, ""))).toEqual([`${route.tool} ${route.ctx} -> 500: ${reason.line}`]);
      });
    }
  }

  test("import-chrome: un TypeError senza messaggio lanciato dal dispatch logga il nome dell'errore, il corpo resta il messaggio", async () => {
    const h = harness({ dispatchThrows: new TypeError("") });
    h.addTopic("t1");
    const r = await warnsOf(h, "/api/topics/t1/browser/import-chrome", { domains: ["example.com"] });
    expect(r.status).toBe(500);
    expect(r.error).toBe("");
    expect(r.lines).toEqual([expect.stringMatching(/ browser_import_chrome t1 -> 500: TypeError$/)]);
  });
});
