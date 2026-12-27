/**
 * A small business's board: three projects and a dozen cards with the names real work has, in the statuses and shapes the
 * board draws differently (a delivery to judge, a card an agent opened without saying when it is done, a long description).
 */
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createTopic, deleteTask, deleteTopic } from "./api-fixtures";
import { boardIdFor, ensureBoardProject } from "./board-project";
import { canonicalTmpDir, canonicalTmpRoot, removeTmpDir } from "./file-project";

export const LONG_DESCRIPTION = [
  "Sul telefono la terza colonna dei prezzi esce dal bordo e il piano più venduto non si vede: chi arriva dalla pubblicità legge due piani su tre.",
  "Serve una scheda per piano, una sotto l'altra, col prezzo in alto e il bottone sempre visibile. Sul computer restano tre colonne.",
  "I testi dei piani non cambiano. Il confronto completo sta in fondo alla pagina, chiuso.",
  "Restano fuori lo sconto annuale e la pagina inglese, che hanno una card loro.",
].join("\n\n");
export const BAR = "A 390 px i tre piani si leggono interi, senza scorrere di lato";

type Project = "sito-vetrina" | "app-prenotazioni" | "gestionale-ordini";
interface Seed { key: string; project: Project; text: string; status: string; priority?: number; by?: "agent"; description?: string; bar?: string; ask?: string }

const SEEDS: Seed[] = [
  { key: "gallery", project: "sito-vetrina", text: "Foto nuove per la galleria", status: "backlog", priority: 3, by: "agent", description: "Le foto dello studio sono del 2022: ne servono dodici nuove, orizzontali, sotto i 300 KB." },
  { key: "map", project: "sito-vetrina", text: "Mappa dello studio nella pagina contatti", status: "backlog", by: "agent", description: "Con l'indirizzo sotto, copiabile, e il link per aprirla nel navigatore." },
  { key: "drag", project: "app-prenotazioni", text: "Spostare un appuntamento trascinandolo", status: "backlog", by: "agent", description: "Dall'agenda del giorno: si trascina, si conferma, parte il messaggio al cliente." },
  { key: "stock", project: "gestionale-ordini", text: "Avviso quando un articolo finisce", status: "backlog", by: "agent", description: "Una mail la mattina con gli articoli sotto la scorta minima." },
  { key: "prices", project: "sito-vetrina", text: "Rifare la tabella dei prezzi per il telefono", status: "todo", priority: 3, description: LONG_DESCRIPTION, bar: BAR, by: "agent" },
  { key: "list", project: "gestionale-ordini", text: "Importare il listino dei fornitori", status: "todo", by: "agent", description: "Un file per fornitore, colonne diverse: va scelto una volta sola quale colonna è il prezzo." },
  { key: "reminder", project: "app-prenotazioni", text: "Promemoria il giorno prima", status: "in_progress", by: "agent", bar: "Il messaggio arriva alle 18 del giorno prima, una volta sola", description: "Chi ha un appuntamento domani riceve un messaggio con ora e indirizzo." },
  { key: "form", project: "sito-vetrina", text: "Modulo di contatto: messaggio di conferma", status: "review", priority: 1, bar: "Dopo l'invio si legge entro quanto si risponde", description: "Dopo l'invio il modulo si svuota e basta: chi scrive non sa se è arrivato e lo rimanda.", ask: "Va bene il testo «Ti rispondiamo entro domani»?", by: "agent" },
  { key: "card", project: "app-prenotazioni", text: "Pagamento con carta rifiutato: cosa vede il cliente", status: "review", by: "agent", description: "Oggi resta sulla pagina bianca. Deve capire che non ha pagato e poter riprovare con un'altra carta." },
  { key: "export", project: "gestionale-ordini", text: "Esportare gli ordini del mese", status: "review", priority: 3, by: "agent", description: "Un foglio con una riga per ordine, pronto per il commercialista." },
];

export interface BoardScene { ids: Record<string, string>; board: Record<string, string>; pathOf: (p: Project) => string; dispose: (request: APIRequestContext) => Promise<void> }

export async function seedBoardScene(request: APIRequestContext, name: string): Promise<BoardScene> {
  const root = `${canonicalTmpRoot()}/e2e-${name}-${Date.now()}`;
  const pathOf = (p: Project) => `${root}/${p}`;
  const ids: Record<string, string> = {};
  const board: Record<string, string> = {};
  const topics: string[] = [];
  for (const p of ["sito-vetrina", "app-prenotazioni", "gestionale-ordini"] as const) {
    mkdirSync(pathOf(p), { recursive: true });
    writeFileSync(`${pathOf(p)}/package.json`, JSON.stringify({ name: p }));
    topics.push((await createTopic(request, p, { projectPath: pathOf(p) })).id);
    await ensureBoardProject(request, boardIdFor(pathOf(p)));
  }
  for (const s of SEEDS) {
    const projectId = boardIdFor(pathOf(s.project));
    const res = await request.post(`/api/boards/${projectId}/tasks`, {
      data: { text: s.text, status: s.status, description: s.description, bar: s.bar, ...(s.by ? { createdBy: "agent:board", source: "riunione del lunedì" } : {}) },
    });
    expect(res.ok(), `POST ${s.text}: ${res.status()}`).toBe(true);
    ids[s.key] = ((await res.json()) as { id: string }).id;
    board[s.key] = projectId;
    const patch = { ...(s.priority !== undefined ? { priority: s.priority } : {}), ...(s.ask ? { humanAsk: s.ask } : {}) };
    if (Object.keys(patch).length) expect((await request.patch(`/api/boards/${projectId}/tasks/${ids[s.key]}`, { data: patch })).ok()).toBe(true);
  }
  return {
    ids, board, pathOf,
    dispose: async (req) => {
      for (const k of Object.keys(ids).reverse()) await deleteTask(req, board[k]!, ids[k]!);
      for (const id of topics.reverse()) await deleteTopic(req, id);
      removeTmpDir(root);
    },
  };
}

/** More projects on the general board, one card each, for the bar's project filters. `boards`: each one's id by name. `dispose` takes them away. */
export async function addSceneProjects(request: APIRequestContext, names: readonly string[]): Promise<{ boards: Record<string, string>; dispose: () => Promise<void> }> {
  const root = canonicalTmpDir("e2e-more-projects");
  const topics: string[] = [];
  const cards: { board: string; id: string }[] = [];
  const boards: Record<string, string> = {};
  const dispose = async () => {
    for (const c of cards) await deleteTask(request, c.board, c.id);
    for (const id of topics) await deleteTopic(request, id);
    removeTmpDir(root);
  };
  try {
    for (const name of names) {
      const path = `${root}/${name}`;
      mkdirSync(path, { recursive: true });
      topics.push((await createTopic(request, name, { projectPath: path })).id);
      const board = boardIdFor(path);
      await ensureBoardProject(request, board);
      boards[name] = board;
      const res = await request.post(`/api/boards/${board}/tasks`, { data: { text: `Rivedere i testi di ${name}`, status: "backlog" } });
      expect(res.ok(), `POST ${name}: ${res.status()}`).toBe(true);
      cards.push({ board, id: ((await res.json()) as { id: string }).id });
    }
  } catch (err) { await dispose(); throw err; }
  return { boards, dispose };
}

/** The general board, on any width. `preset`: «For you» or «All», as if picked the time before. */
export async function openSceneBoard(page: Page, preset: "forYou" | "all", more: Record<string, string> = {}) {
  await page.addInitScript(([p, extra]) => {
    try {
      localStorage.setItem("topics.board.preset", p as string);
      // The filters kept from the time before win over the preset.
      localStorage.removeItem("board:filters-all");
      for (const [k, v] of Object.entries(extra as Record<string, string>)) localStorage.setItem(k, v);
    } catch { /* private mode */ }
  }, [preset, more] as const);
  await page.goto("/");
  // Asked again until the app listens: an event sent before it does is lost.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}
