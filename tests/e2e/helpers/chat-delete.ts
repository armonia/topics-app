/**
 * Fake data and checks shared by the two «delete forever» specs (desktop and
 * phone). Everything lives in the test server's own HOME and data folder.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { createTopic, patchTopic, resetPaneStore } from "./api-fixtures";
import { restartTestServer } from "./restart-test-server";
import { E2E_BASE, E2E_DATA_DIR, E2E_HOME, testServerEnv } from "./test-server";

export const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });
export const dialog = (page: Page) => page.getByTestId("delete-chat-dialog");

/** Every file under `dir` that holds `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) {
      if (name !== "node_modules") out.push(...filesHolding(path, needle));
    } else if (st.isFile() && st.size < 200_000_000 && readFileSync(path).includes(needle)) out.push(path);
  }
  return out;
}

async function upload(request: APIRequestContext, name: string, text: string): Promise<string> {
  const res = await request.post(`${E2E_BASE}/api/upload`, {
    headers: { Origin: E2E_BASE },
    multipart: { file: { name, mimeType: "text/plain", buffer: Buffer.from(text) } },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { path: string }).path;
}

export async function seed(request: APIRequestContext, label: string) {
  const stamp = `${label}${Date.now()}`;
  const secret = `ZEBRA-${stamp}`;
  const make = async (name: string) => {
    const topic = await createTopic(request, name);
    await patchTopic(request, topic.id, { provider: "topics" });
    return topic;
  };
  const gone = await make(`Da eliminare ${stamp}`);
  const kept = await make(`Resta ${stamp}`);
  const own = await upload(request, `mio-${stamp}.txt`, secret);
  const shared = await upload(request, `condiviso-${stamp}.txt`, "file condiviso");
  const session = `e2e0dead-0000-4000-8000-${String(Date.now()).padStart(12, "0").slice(-12)}`;
  const say = async (id: string, role: string, content: string, claudeSessionId?: string) => {
    const res = await request.post(`${E2E_BASE}/api/test/topics/${id}/session-row`, { data: { role, content, claudeSessionId } });
    expect(res.ok()).toBe(true);
  };
  await say(gone.id, "user", `[Attached file: ${own}]\n[Attached file: ${shared}]\n${secret}: guarda questi`, session);
  await say(gone.id, "assistant", `Letto, ${secret}.`);
  await say(kept.id, "user", `Anche qui ${shared}`);

  const project = join(E2E_HOME, ".claude", "projects", `-e2e-${stamp}`);
  const transcript = join(project, `${session}.jsonl`);
  const card = join(project, "memory", "scheda.md");
  mkdirSync(join(project, "memory"), { recursive: true });
  writeFileSync(transcript, `${JSON.stringify({ type: "user", message: secret })}\n`);
  writeFileSync(card, `---\nname: scheda ${stamp}\ndescription: nata dalla chat\nmetadata:\n  originSessionId: ${session}\n---\nfatto\n`);
  const memory = await request.put(`${E2E_BASE}/api/memory/${gone.id}`, { data: { content: `memoria ${secret}` } });
  expect(memory.ok()).toBe(true);
  await resetPaneStore(request, [gone.id, kept.id]);
  return { gone, kept, secret, own, shared, transcript, card };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

export const search = async (request: APIRequestContext, query: string) =>
  ((await (await request.post(`${E2E_BASE}/api/search`, { data: { query } })).json()) as { results: unknown[] }).results;

export async function expectUntouched(request: APIRequestContext, s: Seeded) {
  expect((await request.get(`${E2E_BASE}/api/topics/${s.gone.id}`)).status()).toBe(200);
  expect((await search(request, s.secret)).length).toBeGreaterThan(0);
  for (const path of [s.own, s.shared, s.transcript, s.card]) expect(existsSync(path), path).toBe(true);
}

export async function expectGoneAfterRestart(request: APIRequestContext, s: Seeded, opts: { cardKept: boolean }) {
  await restartTestServer();
  expect((await request.get(`${E2E_BASE}/api/topics/${s.gone.id}`)).status()).toBe(404);
  expect((await request.get(`${E2E_BASE}/api/topics/${s.gone.id}/messages`)).status()).toBe(404);
  expect((await request.get(`${E2E_BASE}/api/memory/${s.gone.id}`)).status()).toBe(404);
  expect(await search(request, s.secret)).toEqual([]);
  for (const path of [s.own, s.transcript]) expect(existsSync(path), path).toBe(false);
  expect(existsSync(s.card), "a card nobody ticked stays").toBe(opts.cardKept);
  // This server has no Trash of the system's: what the chat left waits for a person in Topics' own.
  const trash = join(testServerEnv().TOPICS_HOME!, "removed-folders");
  const holding = filesHolding(E2E_DATA_DIR, s.secret);
  expect(holding.filter((path) => !path.startsWith(trash)), "no file of the server holds the chat's words").toEqual([]);
  expect(holding.some((path) => path.startsWith(trash)), "the files can be taken back").toBe(true);
  // The second chat and the file it shares are intact.
  expect((await request.get(`${E2E_BASE}/api/topics/${s.kept.id}`)).status()).toBe(200);
  expect(existsSync(s.shared)).toBe(true);
  const messages = (await (await request.get(`${E2E_BASE}/api/topics/${s.kept.id}/messages`)).json()) as { messages: unknown[] };
  expect(messages.messages).toHaveLength(1);
}
