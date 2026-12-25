import type { APIRequestContext } from "@playwright/test";
import { createTopic, resetPaneStore, unarchiveTopic } from "./api-fixtures";
import { seedMessage } from "./seed-messages";

const ASKS = [
  "Rifai il listino con i prezzi nuovi e dimmi cosa cambia",
  "Perché la pagina dei preventivi si apre lenta dal telefono?",
  "Sistema lo scroll della chat, a volte mi riporta in fondo",
  "Aggiungi il filtro per data nella lista degli ordini",
  "Prepara la mail per il cliente, poi la rileggo io",
  "Controlla se il backup di stanotte è andato a buon fine",
  "La tabella dei turni ha due righe doppie, trova la causa",
];
const ANSWER = "Ho guardato il punto che dici e la causa è una sola: il dato arriva dopo il primo disegno, quindi la pagina si sistema due volte. L'ho spostato prima, e adesso la prima resa è già quella giusta. ";

/** The text of the person's nth message. */
export const askOf = (n: number): string => `${ASKS[(n - 1) % ASKS.length]} (${n})`;

/** A chat of `prompts` questions, each with an answer of a few paragraphs. */
export async function longChat(request: APIRequestContext, name: string, prompts: number): Promise<{ id: string; name: string; sessionKey: string }> {
  const { id } = await createTopic(request, name);
  const full = await (await request.get(`/api/topics/${id}`)).json();
  const sessionKey = (full.sessionKey ?? full.topic?.sessionKey) as string;
  await seedPrompts(request, sessionKey, id, prompts);
  await unarchiveTopic(request, id);
  await resetPaneStore(request, [id]);
  return { id, name, sessionKey };
}

export async function seedPrompts(request: APIRequestContext, sessionKey: string, prefix: string, prompts: number): Promise<void> {
  const start = Date.now() - prompts * 600_000;
  let parentId: string | null = null;
  for (let n = 1; n <= prompts; n++) {
    const at = start + n * 600_000;
    const ask = `${prefix}-q${n}`;
    await seedMessage(request, { sessionKey, id: ask, role: "user", content: askOf(n), parentId, sortOrder: at, timestamp: new Date(at).toISOString() });
    parentId = `${prefix}-r${n}`;
    // Every seventh answer is several screens long, as real ones are.
    const paragraphs = n % 7 === 0 ? 14 : 2 + (n % 4);
    await seedMessage(request, { sessionKey, id: parentId, role: "assistant", content: Array.from({ length: paragraphs }, () => ANSWER.repeat(2)).join("\n\n"), parentId: ask, sortOrder: at + 1, timestamp: new Date(at + 60_000).toISOString() });
  }
}
