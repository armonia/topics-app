/**
 * A COLUMN WITH EVERY STATE A ROW CAN HAVE, for the specs and the pictures of
 * the rows: two open projects and two folded ones, chats that ask, work, failed,
 * finished and rest, children, cards, a terminal and a page.
 *
 * The rows are the server's own; their states are staged on the socket, so a
 * picture does not depend on what a fake model does. Names are plain ones.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page, type WebSocketRoute } from "@playwright/test";
import type { AttentionSnapshot } from "../../../shared/attention";
import { projectIdForPath } from "../../../shared/board";
import { createTerminalSession, createTopic, deleteTask, deleteTerminalSession, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./api-fixtures";
import { attentionUpdated, sessionKeyOf } from "./attention";
import { canonicalTmpDir, removeTmpDir } from "./file-project";
import { seedMessage } from "./seed-messages";
import { E2E_BASE } from "./test-server";

const MIN = 60_000;
export const SHOP = "negozio-online";
export const STUDIO = "sito-studio";
export const RECIPES = "app-ricette";
export const PHOTOS = "archivio-foto";

export const ROWS = {
  asks: "Prezzi e sconti di gennaio",
  family: "Pagina del carrello sul telefono",
  unread: "Email di conferma ordine",
  failed: "Traduzione delle schede prodotto",
  both: "Controllo accessibilità del checkout",
  still: "Ricerca interna più veloce",
} as const;
export const KIDS = ["Prove sul telefono piccolo", "Testi dei pulsanti", "Misura dei tempi di caricamento"] as const;
const FOLDED = { [STUDIO]: "Testo della pagina contatti", [RECIPES]: "Importa le ricette dal vecchio sito", [PHOTOS]: "Doppioni nella cartella estate" } as const;
const LAST: Record<string, string> = {
  [ROWS.asks]: "Ho preparato le due versioni della pagina.",
  [ROWS.family]: "Divido il lavoro in tre parti e parto.",
  [ROWS.unread]: "Fatto: l\u2019email parte subito dopo il pagamento e riepiloga ordine, spedizione e resi.",
  [ROWS.failed]: "Traduco le prime cento schede.",
  [ROWS.both]: "Sto provando il pagamento con la sola tastiera.",
  [ROWS.still]: "I risultati arrivano in meno di un decimo di secondo anche con tutto il catalogo.",
  [KIDS[0]]: "Il pulsante per pagare resta sotto la tastiera.",
  [KIDS[1]]: "Tre proposte pronte.",
  [KIDS[2]]: "Misuro la prima apertura.",
};
const AGO: Record<string, number> = { [ROWS.asks]: 4, [ROWS.family]: 12, [ROWS.unread]: 9, [ROWS.failed]: 26, [ROWS.both]: 38, [ROWS.still]: 180, [FOLDED[STUDIO]]: 7, [FOLDED[RECIPES]]: 21, [FOLDED[PHOTOS]]: 2880 };
export const QUESTION = "mostro i prezzi con o senza IVA?";

export interface RowScene { root: string; ids: Record<string, string>; keys: Record<string, string>; cards: [string, string][]; terminal: string; path: (project: string) => string }

export async function seedRowScene(request: APIRequestContext): Promise<RowScene> {
  await resetPaneStore(request, []);
  const root = canonicalTmpDir("e2e-row-scene");
  const path = (project: string) => join(root, project);
  const scene: RowScene = { root, ids: {}, keys: {}, cards: [], terminal: "", path };
  for (const project of [SHOP, STUDIO, RECIPES, PHOTOS]) {
    mkdirSync(path(project), { recursive: true });
    writeFileSync(join(path(project), "package.json"), JSON.stringify({ name: project }));
  }
  const chat = async (name: string, project: string) => {
    const { id } = await createTopic(request, name, { projectPath: path(project), provider: "claude-code" });
    scene.ids[name] = id;
    scene.keys[name] = await sessionKeyOf(request, id);
    if (LAST[name]) await seedMessage(request, { sessionKey: scene.keys[name], role: "assistant", content: LAST[name] });
  };
  for (const name of [...Object.values(ROWS), ...KIDS]) await chat(name, SHOP);
  for (const [project, name] of Object.entries(FOLDED)) await chat(name, project);
  for (const kid of KIDS) {
    const moved = await request.post(`${E2E_BASE}/api/topics/${scene.ids[kid]}/move`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { parent: scene.ids[ROWS.family] } });
    expect(moved.ok(), await moved.text()).toBe(true);
  }
  await resetPaneStore(request, []);
  const inner = (project: string) => Object.entries(scene.ids).filter(([name]) => (project === SHOP ? (Object.values(ROWS) as string[]).includes(name) : FOLDED[project as keyof typeof FOLDED] === name)).map(([, id]) => id);
  scene.terminal = (await createTerminalSession(request, { cwd: path(SHOP), name: "Server del negozio" })).id;
  for (const project of [SHOP, STUDIO, RECIPES, PHOTOS]) {
    await seedProjectPane(request, path(project));
    await seedProjectInnerPanes(request, path(project), project === SHOP ? [{ id: "browser:row-scene", type: "browser", title: "Anteprima del negozio", url: "http://localhost:5173" }, { id: `terminal:${scene.terminal}`, type: "terminal", title: "Server del negozio" }] : [], inner(project));
  }
  const card = async (project: string, text: string, status: string, from?: string) => {
    const board = projectIdForPath(path(project));
    const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status, ...(from ? { originTopicId: scene.ids[from] } : {}) } });
    expect(res.status(), await res.text()).toBe(201);
    scene.cards.push([board, ((await res.json()) as { id: string }).id]);
  };
  for (const text of ["Carrello: totale sempre in vista", "Carrello: togli un articolo", "Buono sconto nel carrello"]) await card(SHOP, text, "todo", ROWS.family);
  await card(SHOP, "Spedizione calcolata prima di pagare", "review", ROWS.both);
  for (const text of ["Foto della squadra", "Mappa nella pagina contatti"]) await card(STUDIO, text, "todo");
  return scene;
}

/** A card of the shop with its agent on it: in progress with nobody on it is not at work for any count. */
export async function cardAtWork(request: APIRequestContext, scene: RowScene, text: string): Promise<{ board: string; id: string }> {
  const board = projectIdForPath(scene.path(SHOP));
  const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status: "in_progress" } });
  expect(made.status(), await made.text()).toBe(201);
  const { id } = (await made.json()) as { id: string };
  // No turn is behind it: the server would take the agent off within twenty seconds.
  expect((await request.post(`${E2E_BASE}/api/test/dispatch-hold`, { data: { ms: 120_000 } })).ok()).toBe(true);
  expect((await request.post(`${E2E_BASE}/api/test/tasks/${id}/dispatch-state`, { data: { state: "working" } })).ok()).toBe(true);
  return { board, id };
}

export async function dropRowScene(request: APIRequestContext, scene: RowScene): Promise<void> {
  for (const [board, id] of scene.cards) await deleteTask(request, board, id).catch(() => {});
  if (scene.terminal) await deleteTerminalSession(request, scene.terminal).catch(() => {});
  for (const id of Object.values(scene.ids)) await deleteTopic(request, id).catch(() => {});
  await resetPaneStore(request, []).catch(() => {});
  removeTmpDir(scene.root);
}

/** The states, as the server would write them. */
export function sceneStates(scene: RowScene, now = Date.now()): ReturnType<typeof attentionUpdated>[] {
  const at = (name: string) => new Date(now - (AGO[name] ?? 5) * MIN).toISOString();
  const say = (name: string, over: Partial<AttentionSnapshot> & { state: AttentionSnapshot["state"] }) => attentionUpdated(`topic:${scene.ids[name]}`, { since: at(name), ...over });
  const agent = (id: string) => ({ id, kind: "agent", label: "prove", startedAt: at(ROWS.family) });
  return [
    say(ROWS.asks, { state: "needs-you", reason: "question", detail: QUESTION }),
    say(ROWS.family, { state: "working", background: [agent("a"), agent("b")] }),
    say(ROWS.unread, { state: "finished", unread: 1 }),
    say(ROWS.failed, { state: "finished", outcome: "error", detail: "il servizio di traduzione non risponde" }),
    say(ROWS.both, { state: "working", background: [{ id: "c", kind: "bash", label: "prove del pagamento", startedAt: at(ROWS.both) }] }),
    say(ROWS.still, { state: "finished", lit: false }),
    say(KIDS[0], { state: "working", background: [agent("k")] }),
    say(KIDS[1], { state: "finished", unread: 1 }),
    say(KIDS[2], { state: "finished", lit: false }),
    say(FOLDED[STUDIO], { state: "needs-you", reason: "question", detail: "quale indirizzo metto?" }),
    say(FOLDED[RECIPES], { state: "working", background: [agent("r")] }),
    say(FOLDED[PHOTOS], { state: "finished", lit: false }),
    // The card in review, as the board counts it.
    attentionUpdated(`task:${scene.cards[3]![1]}`, { state: "needs-you", reason: "review", since: at(ROWS.both), projectId: scene.cards[3]![0], cardTitle: "Spedizione calcolata prima di pagare" }),
  ];
}

/**
 * Opens the app on the scene. The attention frames of the server are held back:
 * a card in review wakes its chat, and a real state would take a staged one's
 * place in the middle of a picture. `extra` frames follow the states;
 * `states` are more of them, sent again with every first list.
 */
export async function openRowScene(page: Page, request: APIRequestContext, scene: RowScene, opts: { width?: number; extra?: object[]; states?: object[]; settings?: Record<string, unknown> } = {}): Promise<{ send(frame: object): void; /** The link goes, and no new socket opens. */ drop(): void }> {
  let socket: WebSocketRoute | null = null;
  let down = false;
  await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => {
    if (down) { void ws.close({ code: 1001 }); return; }
    socket = ws;
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      const text = String(m);
      if (text.includes('"attention:updated"')) return;
      if (!text.includes('"attention:init"')) {
        ws.send(m);
        // The snapshot of the turns also says «calm»: what is staged about the computer goes after it.
        if (text.includes('"turn:snapshot"')) for (const frame of opts.extra ?? []) ws.send(JSON.stringify(frame));
        return;
      }
      ws.send(JSON.stringify({ ...JSON.parse(text), rows: [] }));
      for (const frame of [...sceneStates(scene), ...(opts.states ?? [])]) ws.send(JSON.stringify(frame));
    });
  });
  // The last touch of each chat, spread over the day as a used column has it.
  await page.route(/\/api\/topics(?:\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const res = await route.fetch();
    const body = (await res.json()) as { topics?: Record<string, { name: string; updatedAt: string }> };
    for (const t of Object.values(body.topics ?? {})) if (AGO[t.name]) t.updatedAt = new Date(Date.now() - AGO[t.name]! * MIN).toISOString();
    return route.fulfill({ response: res, json: body });
  });
  await page.addInitScript((settings) => {
    localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), ...settings }));
  }, { sidebarWidth: opts.width ?? 256, tabsPosition: "side", language: "it", ...opts.settings });
  // One question pinned while its chat works on.
  const url = `${E2E_BASE}/api/sessions/${encodeURIComponent(scene.keys[ROWS.both]!)}/open-questions`;
  const { questions } = (await (await request.get(url)).json()) as { questions: unknown[] };
  if (questions.length === 0) {
    const pinned = await request.post(url, { data: { class: "decision", question: "Tengo il vecchio colore dei pulsanti?", options: [{ label: "Sì" }, { label: "No" }] } });
    expect(pinned.status(), await pinned.text()).toBe(201);
  }
  await page.goto("/");
  // The shop open, the others folded: the app unfolds by itself the project of an open pane.
  for (const project of [SHOP, STUDIO, RECIPES, PHOTOS]) {
    const arrow = page.getByTestId(`project-chevron-${project}`);
    await expect(async () => {
      if ((await arrow.getAttribute("aria-expanded")) !== String(project === SHOP)) await arrow.click();
      await expect(arrow).toHaveAttribute("aria-expanded", String(project === SHOP), { timeout: 1_000 });
    }).toPass({ timeout: 30_000 });
  }
  return {
    send: (frame) => socket!.send(JSON.stringify(frame)),
    drop: () => { down = true; void socket!.close({ code: 1001 }); },
  };
}
