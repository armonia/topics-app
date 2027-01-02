/**
 * THE SCENE OF THE STUDY «everything is decided on the card»: nine cards up to the person, one of each kind, written by
 * the doors the agents really use (`comment_task` with options, `ask_user_question` with pictures, explanations and two
 * questions, a delivery with its summary). Nothing is put on the wire: what the board draws is what those writers leave.
 */
import { expect, type APIRequestContext, type Browser } from "@playwright/test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTopic, deleteTask, deleteTopic } from "./api-fixtures";
import { boardIdFor, ensureBoardProject } from "./board-project";
import { canonicalTmpDir, removeTmpDir } from "./file-project";
import { E2E_DATA_DIR } from "./test-server";

const HOUR = 3_600_000;
const PROJECTS = ["sito", "ordini", "agenda", "gioco"] as const;
type Project = (typeof PROJECTS)[number];

interface Option { label: string; description?: string; image?: string; recommended?: boolean }
interface Ask { question: string; class: string; options: Option[] }
interface Seed {
  key: string; project: Project; text: string; hours: number;
  /** A question of `comment_task`, in the words an agent writes. */
  comment?: { question: string; options: string[]; class?: string };
  /** One or more questions of `ask_user_question`. */
  asks?: Ask[];
  /** A finished work: what it changes, and its proof. */
  change?: string; proof?: string;
  /** It asks while it is still at work: it stays in its column. */
  working?: boolean;
}

const seeds = (media: (name: string) => string): Seed[] => [
  { key: "form", project: "sito", text: "Modulo di contatto", hours: 28, comment: { question: "Entro quando promettiamo una risposta?", options: ["Domani (consigliata)", "Due giorni"] } },
  { key: "theme", project: "sito", text: "Colori del tema scuro", hours: 27, asks: [{ question: "Quale sfondo tengo per il tema scuro?", class: "visual", options: [{ label: "Grigio caldo", image: media("warm.png"), recommended: true }, { label: "Blu notte", image: media("night.png") }] }] },
  { key: "prices", project: "sito", text: "Tabella dei prezzi sul telefono", hours: 3, change: "I tre piani si leggono interi, uno sotto l'altro.", proof: media("prices.png") },
  { key: "disk", project: "ordini", text: "Disco del computer quasi pieno", hours: 50, asks: [{ question: "Quale cartella cancello per prima?", class: "irreversible", options: [{ label: "I giochi vecchi", description: "111 GB, si riscaricano", recommended: true }, { label: "I salvataggi del 14", description: "106 GB, non si recuperano" }] }] },
  {
    key: "reminder", project: "agenda", text: "Promemoria il giorno prima", hours: 5, asks: [
      { question: "A che ora parte il promemoria?", class: "decision", options: [{ label: "Alle 18", recommended: true }, { label: "Alle 9" }] },
      { question: "Mando il promemoria anche a chi ha prenotato oggi?", class: "decision", options: [{ label: "Sì", recommended: true }, { label: "No" }] },
    ],
  },
  { key: "export", project: "ordini", text: "Esportare gli ordini del mese", hours: 26, change: "Un foglio con una riga per ordine, pronto per il commercialista." },
  { key: "digest", project: "ordini", text: "Riepilogo degli ordini", hours: 49, comment: { question: "Ogni quanto mando il riepilogo?", options: ["Ogni lunedì (consigliata)", "Ogni giorno", "Ogni mese", "Su richiesta", "Mai"] } },
  { key: "fall", project: "gioco", text: "Ripartenza dopo una caduta", hours: 51, comment: { question: "Se il giocatore cade tre volte nello stesso punto, lo faccio ripartire dall'ultimo salvataggio anche se perde le monete raccolte, o lo rimetto a inizio livello con tutte le monete?", options: ["Dal salvataggio (consigliata)", "Da capo"] } },
  { key: "shoulders", project: "gioco", text: "Spalle che si alzano da ferme", hours: 52, change: "Le spalle restano ferme mentre il personaggio aspetta.", proof: media("shoulders.webm") },
  { key: "space", project: "sito", text: "Spazio del disco nella pagina Consumi", hours: 2, working: true, asks: [{ question: "Metto prima i progetti o le cartelle?", class: "decision", options: [{ label: "I progetti", recommended: true }, { label: "Le cartelle" }] }] },
];

/** The pictures of the scene: drawn here, so what is judged is a picture and not a flat colour. */
async function drawPictures(browser: Browser, media: (name: string) => string): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  const dashboard = (bg: string, panel: string, line: string) => `<body style="margin:0;background:${bg}"><svg width="960" height="600"><rect width="200" height="600" fill="${panel}"/>
    ${[60, 120, 180].map((y) => `<rect x="30" y="${y}" width="120" height="16" rx="8" fill="#fff8"/>`).join("")}
    ${[240, 590].map((x) => `<rect x="${x}" y="40" width="320" height="150" rx="16" fill="${panel}"/><rect x="${x + 30}" y="100" width="180" height="40" rx="10" fill="#fffc"/>`).join("")}
    <rect x="240" y="220" width="670" height="340" rx="16" fill="${panel}"/><polyline points="270,500 380,420 480,470 610,330 720,380 870,270" fill="none" stroke="${line}" stroke-width="14"/></svg></body>`;
  const plans = `<body style="margin:0;background:#dbe4ef"><svg width="960" height="600"><rect x="280" y="20" width="400" height="700" rx="40" fill="#fff" stroke="#111" stroke-width="10"/>
    ${[70, 260, 450].map((y, i) => `<rect x="310" y="${y}" width="340" height="165" rx="18" fill="${i === 1 ? "#d6f5e3" : "#f1f3f6"}" stroke="${i === 1 ? "#0a8f55" : "#ccd"}" stroke-width="4"/><rect x="335" y="${y + 28}" width="150" height="20" rx="8" fill="#333"/><rect x="335" y="${y + 68}" width="220" height="14" rx="7" fill="#99a"/><rect x="335" y="${y + 105}" width="290" height="36" rx="10" fill="${i === 1 ? "#0a8f55" : "#ccd"}"/>`).join("")}</svg></body>`;
  try {
    for (const [name, html] of [["warm.png", dashboard("#1d1a17", "#2b2723", "#f0b429")], ["night.png", dashboard("#0c1730", "#182748", "#5b9dff")], ["prices.png", plans]] as const) {
      await page.setContent(html);
      writeFileSync(media(name), await page.screenshot());
    }
  } finally { await page.close(); }
  copyFileSync(join(__dirname, "../fixtures/video/clip.webm"), media("shoulders.webm"));
}

export interface DecideScene {
  ids: Record<string, string>;
  board: Record<string, string>;
  /** What the persons wrote on a card, oldest first. */
  words: (key: string) => Promise<string[]>;
  status: (key: string) => Promise<string>;
  dispose: () => Promise<void>;
}

/** `keys`: which of the cards (all of them by default: nine up to the person, one that asks while it works), in the order of the drawing. */
export async function seedDecideScene(request: APIRequestContext, browser: Browser, keys?: readonly string[]): Promise<DecideScene> {
  const root = canonicalTmpDir("e2e-decide");
  // Served by /api/media: inside the test server's own data.
  const mediaDir = join(E2E_DATA_DIR, ".app-data", "media", `decide-${Date.now()}`);
  mkdirSync(mediaDir, { recursive: true });
  const media = (name: string) => join(mediaDir, name);
  await drawPictures(browser, media);
  const ids: Record<string, string> = {};
  const board: Record<string, string> = {};
  const topics: string[] = [];
  const ok = async (res: Awaited<ReturnType<APIRequestContext["post"]>>, what: string) => { expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true); return res; };
  // A card whose agent is bound and not in a turn is what the reconcile takes back after two sweeps.
  await request.post("/api/test/dispatch-hold", { data: { ms: 10 * 60_000 } });
  for (const p of PROJECTS) {
    mkdirSync(`${root}/${p}`, { recursive: true });
    writeFileSync(`${root}/${p}/package.json`, JSON.stringify({ name: p }));
    topics.push((await createTopic(request, p, { projectPath: `${root}/${p}` })).id);
    await ensureBoardProject(request, boardIdFor(`${root}/${p}`));
  }
  const chosen = seeds(media).filter((s) => !keys || keys.includes(s.key));
  // Review draws the last touched first: the scene is written from its end.
  for (const s of [...chosen].reverse()) {
    const projectId = board[s.key] = boardIdFor(`${root}/${s.project}`);
    const at = `/api/boards/${projectId}/tasks`;
    const { id } = (await (await ok(await request.post(at, { data: { text: s.text, status: "backlog", createdBy: "agent:board", source: "scena di prova" } }), s.key)).json()) as { id: string };
    ids[s.key] = id;
    const agent = await createTopic(request, `Agente ${s.text}`, { projectPath: `${root}/${s.project}` });
    topics.push(agent.id);
    const session = encodeURIComponent(`topic:${agent.id.slice(0, 8)}`);
    await ok(await request.patch(`${at}/${id}`, { data: { status: "in_progress" } }), `${s.key} at work`);
    await ok(await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId: agent.id } }), `${s.key} bound`);
    if (s.asks) {
      const res = await ok(await request.post(`/api/sessions/${session}/ask-user`, { data: { legMs: 100, questions: s.asks } }), `${s.key} asks`);
      expect(await res.json(), `${s.key}: the question is open`).toMatchObject({ pending: true });
    }
    if (s.comment) await ok(await request.post(`/api/sessions/${session}/tasks/${id}/comments`, { data: { content: s.comment.question, options: s.comment.options,
      // A question for a person comes with its one sentence and what a yes does, or the server refuses it.
      humanAskShort: s.comment.question.length <= 90 ? s.comment.question : `${s.comment.question.slice(0, 88)}…?`,
      humanAskYes: "Il lavoro segue la scelta." } }), `${s.key} comments`);
    if (s.change) {
      const summary = `**Cosa e perché**: ${s.change}\n**Prova**: allegata\n**Come verificarlo tu**: guarda la foto\n**Rischio e come si annulla**: nessuno\n**Decisione**: va bene così?`;
      await ok(await request.patch(`/api/sessions/${session}/tasks/${id}`, { data: { status: "review", summary, ...(s.proof ? { previewImage: s.proof } : {}) } }), `${s.key} delivers`);
      if (s.proof) await ok(await request.patch(`${at}/${id}`, { data: { previewImage: s.proof } }), `${s.key} proof`);
    } else if (!s.working) await ok(await request.patch(`${at}/${id}`, { data: { status: "review" } }), `${s.key} in review`);
    if (s.working) continue;
    await ok(await request.post(`/api/test/tasks/${id}/review-at`, { data: { at: new Date(Date.now() - s.hours * HOUR).toISOString() } }), `${s.key} waits`);
  }
  // A picture is checked after the card is written, and that writes the card again: the order is given once they are all in.
  for (const s of [...chosen].reverse()) await ok(await request.patch(`/api/boards/${board[s.key]}/tasks/${ids[s.key]}`, { data: { priority: 3 } }), `${s.key} in its place`);
  const read = async (key: string) => (await (await request.get(`/api/boards/${board[key]}/tasks/${ids[key]}`)).json()) as { task: { status: string }; comments: { author: string; kind: string; content: string }[] };
  return {
    ids, board,
    words: async (key) => (await read(key)).comments.filter((c) => c.author === "user" && c.kind === "comment").map((c) => c.content),
    status: async (key) => (await read(key)).task.status,
    dispose: async () => {
      for (const key of Object.keys(ids)) await deleteTask(request, board[key]!, ids[key]!);
      for (const id of topics.reverse()) await deleteTopic(request, id);
      removeTmpDir(root);
      removeTmpDir(mediaDir);
    },
  };
}
