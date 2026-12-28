/**
 * A chat as it is on a working day, for the tablet specs: a project with files,
 * a goal the agent proposed with its plan, four sub-agents at work, the files
 * the chat wrote, and an answer long enough to scroll.
 *
 * The goal, the chats and the project are real. What works now and what the
 * chat wrote are answered here: four real children and fourteen real files
 * would say the same to the layout, and take a minute.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import type { LiveAgentRow } from "../../../shared/live-work";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane, waitForPaneStoreQuiet } from "./api-fixtures";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./file-project";
import { seedMessage } from "./seed-messages";
import { E2E_BASE } from "./test-server";

export interface TabletScene {
  topicId: string;
  topicName: string;
  project: string;
}

const PARAGRAPHS = [
  "Il telefono è a posto: le pagine web si aprono, i video partono e le foto si vedono a tutta larghezza.",
  "La barra in alto e il terzo gruppo sono ripartiti. Il primo chiude stasera, il secondo ha ancora due prove da rifare con i dati di oggi.",
  "Il computer è sotto sforzo, quindi la ricerca sulla causa della rete aspetta che si raffreddi: il blocco può ricapitare.",
  "Da te non serve niente. Quando finisce la prova completa ti scrivo qui, con le foto di prima e dopo una accanto all'altra.",
  "Fine di tutto: verso le tre del pomeriggio di martedì, restano diciassette cose.",
];

const CHILDREN: Array<[string, string, number]> = [
  ["Cura della colonna: forma, movimento, scorrimento", "Riparto dallo stato vero dei rami e guardo cosa manca", 5_700],
  ["Dal telefono: pagine web, video e foto che non si vedono", "Provo il video sulla rete lenta", 1_690],
  ["Barra in alto: icone dopo il titolo, contenuto sotto", "Prima metto al sicuro il lavoro con un salvataggio", 218],
  ["Rete muta per novanta minuti: causa e ripresa", "Leggo il registro di stanotte", 27],
];

function childRows(count: number): LiveAgentRow[] {
  return CHILDREN.slice(0, count).map(([name, preview, minutes], i) => ({
    kind: "agent", id: `tablet-child-${i}`, name, preview, runtime: "topics", state: "working",
    startedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    ...(i ? { estimate: { firstMs: [0, 3_000, 796, 177][i] * 60_000, reviseAtMs: null, revisedMs: null } } : {}),
  }));
}

/** The project, its chat, the goal and the answer. */
export async function seedTabletScene(request: APIRequestContext): Promise<TabletScene> {
  // The folder's name is on screen: a plain one, inside a folder that is unique.
  const project = join(canonicalTmpDir("e2e-tablet"), "negozio-online");
  for (const dir of ["catalogo/immagini", "catalogo/schede", "ordini/spedizioni", "pagine", "stili"]) mkdirSync(`${project}/${dir}`, { recursive: true });
  for (const file of ["README.md", "package.json", "pagine/carrello.tsx", "pagine/prodotto.tsx", "ordini/fattura.ts", "ordini/ritiro-in-negozio.ts", "stili/base.css", "catalogo/prezzi.json"]) writeFileSync(`${project}/${file}`, "// prova\n".repeat(40));
  initGitRepo(project);
  const topicName = "Rifare la pagina del carrello";
  const { id: topicId } = await createTopic(request, topicName, { projectPath: project });
  const others: string[] = [];
  for (const name of ["Preventivo per la fiera", "Foto dei prodotti nuovi", "Spedizioni di gennaio"]) others.push((await createTopic(request, name, { projectPath: project })).id);
  const { topics } = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
  const sessionKey = topics[topicId].sessionKey;
  const start = Date.now() - 3 * 3_600_000;
  for (let i = 0; i < 4; i++) {
    await seedMessage(request, { sessionKey, role: "user", content: ["Il carrello dal telefono non si legge", "Rifai anche il riepilogo", "Come siamo messi?", "Ho trovato il computer fermo al rientro, cosa è successo?"][i], sortOrder: start + i * 1000, timestamp: new Date(start + i * 1000).toISOString() });
    await seedMessage(request, { sessionKey, role: "assistant", content: PARAGRAPHS.join("\n\n"), sortOrder: start + i * 1000 + 500, timestamp: new Date(start + i * 1000 + 500).toISOString() });
  }
  const goal = (await (await request.put(`${E2E_BASE}/api/topics/${topicId}/goal`, { data: { content: "Negozio perfetto da ogni schermo: chiudere i commenti di chi lo usa", createdBy: "agent" } })).json()).goal as { id: string };
  await request.put(`${E2E_BASE}/api/goals/${goal.id}/steps`, {
    data: { steps: Array.from({ length: 42 }, (_, i) => ({ content: i === 25 ? "Dal telefono: pagine web, video e foto che non si vedono (prova completa verde, in coda)" : `Passo ${i + 1} del lavoro sul negozio`, status: i < 25 ? "completed" : i === 25 ? "in_progress" : "pending" })) },
  });
  await resetPaneStore(request, []);
  await seedProjectPane(request, project);
  await seedProjectInnerChats(request, project, [topicId, ...others]);
  await waitForPaneStoreQuiet(request);
  return { topicId, topicName, project };
}

export async function dropTabletScene(request: APIRequestContext, scene: TabletScene): Promise<void> {
  await deleteTopic(request, scene.topicId).catch(() => {});
  removeTmpDir(dirname(scene.project));
}

/** What works now and what the chat wrote, answered before the page loads. */
export async function stubTabletWork(page: Page, scene: TabletScene, children = 4): Promise<void> {
  await page.route(`**/api/topics/${scene.topicId}/live-work`, (route) => route.fulfill({ json: { rows: childRows(children) } }));
  await page.route(`**/api/topics/${scene.topicId}/changes`, (route) => route.fulfill({
    json: {
      files: Array.from({ length: 14 }, (_, i) => ({ path: `pagine/carrello-${i + 1}.tsx`, kind: "modified", turns: 1, lastAt: new Date().toISOString(), added: 12, removed: 3 })),
      git: { root: scene.project, branch: "main", base: "main", dirty: 0 }, revs: null,
    },
  }));
}
