/**
 * A report a `turn-end` hook made the agent write again is shown once: the new
 * one, with the old one behind the message's menu (CHAT-REWRITE-01).
 *
 * The live turn is a REAL one: the native runtime, a real shell and a real
 * `hooks.json` in the test server's home, so the server itself sends the hook's
 * row. Only the model is fake (`helpers/fake-anthropic-api.ts`). The other
 * shapes (several rewrites in a row, a hook asking for other work) are seeded.
 *
 * The last test walks one scene through three widths and two themes, and keeps
 * a picture of each (in `REWRITE_SHOTS`, or in its own output folder).
 *
 * @covers CHAT-REWRITE-01
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_DATA_DIR, E2E_HOME } from "./helpers/test-server";
import { longPress } from "./helpers/long-press";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";
import { VIDEO_ON } from "./video-evidence";

test.use({ video: VIDEO_ON });
hermetic(test);

// The shape of a real case, with names of no one: a report over the length cap
// and the same report said shorter.
const LONG = "**La coda è ripartita dopo tre ore di fermo:** avevo riacceso i server di casa, che non reggono quelle prove, e nel frattempo nessuna modifica è entrata.\n\n"
  + "In fila ci sono quattordici modifiche, compresa la nuova scheda. Il primo registro arriva domani alle nove, non oggi come ti avevo scritto.\n\n"
  + "Il disco ha venticinque gigabyte liberi, ancora pochi per due compilazioni insieme.\n\n"
  + "Ho anche riprovato il lavoro automatico che avevi chiesto e il sistema lo rifiuta agli agenti: i sei restano spenti, sbloccabili soltanto a mano.\n\n"
  + "Non chiuderla: aspetta la coda, i lavori spenti e il rimborso.";
const SHORT = "**La coda è ripartita dopo tre ore di fermo.** In fila quattordici modifiche, compresa la nuova scheda.\n\n"
  + "Il primo registro arriva domani alle nove, non oggi. Il disco ha venticinque gigabyte liberi, ancora pochi.\n\n"
  + "I sei lavori automatici restano spenti: il sistema li rifiuta agli agenti.\n\n"
  + "Non chiuderla: aspetta la coda, i lavori spenti e il rimborso.";
const BRIEF = "**La coda è ripartita.** Quattordici modifiche in fila, compresa la nuova scheda; venticinque gigabyte liberi, ancora pochi.\n\n"
  + "Il primo registro arriva domani alle nove. I sei lavori automatici restano spenti.\n\n"
  + "Non chiuderla: aspetta la coda e il rimborso.";
const RETROSPECTIVE = "Retrospettiva fatta: il tempo è andato nelle prove ripetute, ora lo dice una scheda di memoria e la regola sta nel file del progetto.";
const REASON = "Il resoconto è troppo lungo: riscrivilo più corto.";
/** Only in the old wording: what the find has to reach, and the export must not carry. */
// The live turn ends without «do not close»: that line pins a bar over the
// composer, which moves the whole chat up with or without this rule.
const unpinned = (text: string) => text.replace("Non chiuderla: aspetta", "Restano aperti:");
const ONLY_OLD = "sbloccabili";
const ONLY_NEW = "I sei lavori automatici restano spenti";

const SCRIPTS: Record<string, FakeRound[]> = {
  rewrite: [
    { text: "Controllo la coda.", tools: [{ name: "bash", input: { command: "echo quattordici" } }] },
    { text: unpinned(LONG) },
    // Held: the old report, the hook's line and the new one are on screen together.
    { text: unpinned(SHORT), holdMs: 30_000, releasable: "hold" },
  ],
};

const bubble = (page: Page, text: string): Locator => page.locator('[data-testid="chat-message"][data-role="assistant"]').filter({ hasText: text });
const hookLines = (page: Page) => page.locator('[data-testid="hook-nudge-row"]');
const oldWords = (page: Page) => page.getByText(ONLY_OLD, { exact: false });
const topY = (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().top);
const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function nativeRuntime(body: { on: boolean; workspace?: string }): Promise<unknown> {
  const res = await fetch(`${E2E_BASE}/api/test/native-runtime`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function openChat(page: Page, request: APIRequestContext, topicId: string): Promise<void> {
  await resetPaneStore(request, [topicId]);
  await page.goto(`/tab/chat/${topicId}`);
}

/** On a phone the conversation list opens over the chat: its own row puts it away. */
async function closeDrawer(page: Page, name: string): Promise<void> {
  const drawer = page.locator('[data-sidebar][data-drawer="open"]');
  if ((page.viewportSize()?.width ?? 1280) >= 600 || !(await drawer.count())) return;
  await drawer.getByText(name, { exact: true }).first().click();
  await expect(drawer).toHaveCount(0);
}

async function toggleFromMenu(row: Locator): Promise<void> {
  await row.hover();
  await row.getByTestId("previous-versions-toggle").click();
}

/** Twelve plain exchanges before the scene, so the chat scrolls and its foot is where a reader sits. */
async function seedBefore(request: APIRequestContext, sessionKey: string): Promise<number> {
  const t0 = Date.now() - 3_600_000;
  for (let i = 0; i < 24; i++) {
    await seedMessage(request, {
      sessionKey, role: i % 2 === 0 ? "user" : "assistant",
      content: i % 2 === 0 ? `Domanda numero ${i / 2 + 1} di prima` : "Risposta di prima, una riga sola che occupa il suo posto.",
      timestamp: new Date(t0 + i * 1000).toISOString(), sortOrder: t0 + i,
    });
  }
  return t0;
}

test.describe("un resoconto riscritto, dal vivo", () => {
  test.describe.configure({ timeout: 120_000 });

  let fake: FakeAnthropic | null = null;
  let undoFake: (() => void) | null = null;
  let workspace = "";
  const hooksFile = join(E2E_DATA_DIR, ".topics-home", "hooks.json");

  test.beforeAll(async () => {
    fake = await startFakeAnthropic(SCRIPTS);
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "rewritten-report-"));
    // Blocks once per chain: the second time `stop_hook_active` is true.
    const hook = join(workspace, "too-long.sh");
    writeFileSync(hook, `#!/bin/sh\nif grep -q '"stop_hook_active":false'; then printf '%s' '${JSON.stringify({ decision: "block", reason: REASON })}'; fi\n`, { mode: 0o755 });
    mkdirSync(join(E2E_DATA_DIR, ".topics-home"), { recursive: true });
    writeFileSync(hooksFile, JSON.stringify({ hooks: [{ event: "turn-end", cmd: hook }] }));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    rmSync(hooksFile, { force: true });
    await nativeRuntime({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  test("the new report takes the old one's place without moving, and the old one is behind the menu", async ({ page, request }, testInfo) => {
    const topic = await createTopic(request, `Coda ripartita ${Date.now()}`);
    await patchTopic(request, topic.id, { provider: "topics" });
    await seedBefore(request, `topic:${topic.id.slice(0, 8)}`);
    await page.addInitScript(() => {
      // Both engines: WebKit gives a test no clipboard to read back.
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { (window as unknown as { __copied?: string }).__copied = t; } } });
    });
    await openChat(page, request, topic.id);
    const input = page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
    await input.fill("SCEN:rewrite come va la coda?");
    await input.press("Enter");

    // While the new report is being written, everything is on screen.
    const newReport = page.getByText(ONLY_NEW, { exact: false });
    await expect(newReport).toBeVisible({ timeout: 45_000 });
    await expect(hookLines(page)).toBeVisible();
    await expect(oldWords(page)).toBeVisible();
    const rowBox = () => bubble(page, ONLY_NEW).evaluate((el) => { const r = el.getBoundingClientRect(); return `${Math.round(r.height)}px high, ends at ${Math.round(r.bottom)}`; });
    const before = await topY(newReport);
    const rowBefore = await rowBox();
    fake!.release("rewrite");

    // Finished: one report, no line of the hook, the work of the first reply still there.
    await expect(hookLines(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(oldWords(page)).toHaveCount(0);
    await expect(page.getByText("Controllo la coda.")).toBeVisible();
    await expect(page.locator('[data-testid^="tool-call-row-"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="chat-streaming-indicator"]')).toHaveCount(0);
    // The reader at the bottom: the new report did not jump.
    const after = await topY(newReport);
    testInfo.annotations.push({ type: "new-report-top", description: `${Math.round(before)} -> ${Math.round(after)}` });
    console.log(`new report top: ${Math.round(before)} -> ${Math.round(after)} (${testInfo.project.name}); its row was ${rowBefore}, is ${await rowBox()}`);
    expect(Math.abs(after - before)).toBeLessThanOrEqual(2);

    // Behind the menu: open, the old words and the hook's line; closed again.
    const row = bubble(page, ONLY_NEW);
    await toggleFromMenu(row);
    await expect(page.getByTestId("previous-versions")).toContainText(ONLY_OLD);
    await expect(page.getByTestId("previous-versions").getByTestId("hook-nudge-row")).toContainText("troppo lungo");
    // It opens above: the report the reader is on stays where it was.
    await expect.poll(async () => Math.abs((await topY(newReport)) - after)).toBeLessThanOrEqual(2);
    await toggleFromMenu(row);
    await expect(oldWords(page)).toHaveCount(0);
    await expect.poll(async () => Math.abs((await topY(newReport)) - after)).toBeLessThanOrEqual(2);

    // Copy gives the new report.
    await row.hover();
    await row.getByRole("button", { name: /Copy message|Copia il messaggio|Copia messaggio/ }).click();
    const copied = await page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");
    expect(copied).toContain(ONLY_NEW);
    expect(copied).not.toContain(ONLY_OLD);

    // The find reaches the replaced text and opens it.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press(`${MOD}+f`);
    const bar = page.getByTestId("find-bar").filter({ visible: true }).first();
    await bar.getByTestId("find-input").fill(ONLY_OLD);
    await expect(bar.getByTestId("find-count")).toContainText("1");
    await bar.getByTestId("find-input").press("Enter");
    await expect(page.getByTestId("previous-versions")).toContainText(ONLY_OLD);
    await page.keyboard.press("Escape");
    await toggleFromMenu(row);
    await expect(oldWords(page)).toHaveCount(0);

    // After a reload it reads the same.
    await page.reload();
    await expect(page.getByText(ONLY_NEW, { exact: false })).toBeVisible({ timeout: 30_000 });
    await expect(hookLines(page)).toHaveCount(0);
    await expect(oldWords(page)).toHaveCount(0);

    // The export writes the chat as it reads.
    const download = page.waitForEvent("download");
    await input.fill("/export");
    await input.press("Enter");
    const markdown = readFileSync((await (await download).path())!, "utf8");
    expect(markdown).toContain(ONLY_NEW);
    expect(markdown).not.toContain(ONLY_OLD);
    expect(markdown).not.toContain(REASON);

    // A fork reads the same way: it copies the rows, the rule is derived again.
    await input.fill("/fork");
    await input.press("Enter");
    await expect(page).not.toHaveURL(new RegExp(topic.id), { timeout: 30_000 });
    await expect(page.getByText(ONLY_NEW, { exact: false }).filter({ visible: true })).toBeVisible({ timeout: 30_000 });
    await expect(hookLines(page).filter({ visible: true })).toHaveCount(0);
    await expect(oldWords(page).filter({ visible: true })).toHaveCount(0);

    await deleteTopic(request, topic.id);
  });
});

/** A reply, the hook's row, a reply: seeded as the server writes them. */
async function seedScene(request: APIRequestContext, sessionKey: string): Promise<void> {
  const t0 = Date.now() - 600_000;
  let i = 0;
  const seed = (role: "user" | "assistant", content: string, blocks?: Record<string, unknown>[]) => {
    const at = t0 + i++ * 1000;
    return seedMessage(request, { sessionKey, role, content, ...(blocks ? { blocks } : {}), timestamp: new Date(at).toISOString(), sortOrder: at });
  };
  const nudge = () => seed("user", REASON, [{ kind: "hook-nudge", attempt: 1 }]);
  const report = (text: string) => seed("assistant", text, [{ kind: "text", text }]);
  await seed("user", "Come va la coda?");
  await report(LONG);
  await nudge();
  await report(SHORT);
  await nudge();
  await report(BRIEF);
  await nudge();
  await seed("assistant", RETROSPECTIVE, [
    { kind: "tool", toolCall: { id: "tc-retro", name: "bash", args: { command: "ls memory" }, status: "success", detail: { type: "shell", command: "ls memory", output: "index.md\n", exitCode: 0 } } },
    { kind: "text", text: RETROSPECTIVE },
  ]);
}

test.describe("un resoconto riscritto, le altre forme", () => {
  test("two rewrites end in one, and a hook asking for other work hides nothing", async ({ page, request }) => {
    const topic = await createTopic(request, `Due riscritture ${Date.now()}`);
    await seedScene(request, `topic:${topic.id.slice(0, 8)}`);
    await openChat(page, request, topic.id);
    await expect(page.getByText(RETROSPECTIVE)).toBeVisible({ timeout: 30_000 });
    await expect(oldWords(page)).toHaveCount(0);
    // The one line left is the retrospective's: that turn replaced nothing.
    await expect(hookLines(page)).toHaveCount(1);
    await expect(page.getByTestId("previous-versions-toggle")).toHaveCount(1);
    const row = bubble(page, "Quattordici modifiche in fila");
    await toggleFromMenu(row);
    await expect(page.getByTestId("previous-version")).toHaveCount(2);
    await deleteTopic(request, topic.id);
  });

  test.describe("col dito", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test("holding the message opens its menu, and the previous version from there", async ({ page, request }) => {
      const topic = await createTopic(request, `Col dito ${Date.now()}`);
      await seedScene(request, `topic:${topic.id.slice(0, 8)}`);
      await openChat(page, request, topic.id);
      await expect(page.getByText(RETROSPECTIVE)).toBeVisible({ timeout: 30_000 });
      await closeDrawer(page, topic.name);
      const row = bubble(page, "Quattordici modifiche in fila");
      const id = await row.getAttribute("data-message-id");
      const toggle = row.getByTestId("previous-versions-toggle");
      // The toolbar is in the DOM at opacity zero: wait for the class the hold sets.
      await longPress(page, `[data-testid="chat-message"][data-message-id="${id}"]`, { until: row.locator('[data-testid="message-toolbar"].opacity-100') });
      await toggle.tap();
      await expect(page.getByTestId("previous-version")).toHaveCount(2);
      await deleteTopic(request, topic.id);
    });
  });
});

test.describe("un resoconto riscritto, le foto", () => {
  test("the scene at three widths, light and dark", async ({ page, request }, testInfo) => {
    const dir = process.env.REWRITE_SHOTS ?? testInfo.outputPath("shots");
    test.setTimeout(150_000); // eighteen pictures: WebKit on a busy runner takes over the default 30 s
    mkdirSync(dir, { recursive: true });
    const topic = await createTopic(request, "Coda ripartita");
    const sessionKey = `topic:${topic.id.slice(0, 8)}`;
    const t0 = Date.now() - 600_000;
    await seedMessage(request, { sessionKey, role: "user", content: "Come va la coda?", timestamp: new Date(t0).toISOString(), sortOrder: t0 });
    await seedMessage(request, { sessionKey, role: "assistant", content: LONG, blocks: [{ kind: "text", text: LONG }], timestamp: new Date(t0 + 1000).toISOString(), sortOrder: t0 + 1 });
    await seedMessage(request, { sessionKey, role: "user", content: REASON, blocks: [{ kind: "hook-nudge", attempt: 1 }], timestamp: new Date(t0 + 2000).toISOString(), sortOrder: t0 + 2 });
    await seedMessage(request, { sessionKey, role: "assistant", content: SHORT, blocks: [{ kind: "text", text: SHORT }], timestamp: new Date(t0 + 3000).toISOString(), sortOrder: t0 + 3 });
    for (const [width, height] of [[390, 844], [834, 1112], [1440, 900]] as const) {
      for (const theme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: theme });
        await openChat(page, request, topic.id);
        await expect(page.getByText(ONLY_NEW, { exact: false })).toBeVisible({ timeout: 30_000 });
        await closeDrawer(page, topic.name);
        await page.screenshot({ path: join(dir, `${width}-${theme}.png`) });
        const toggle = page.getByTestId("previous-versions-toggle");
        // Soft: without the rule the test goes red and still takes every «before» picture.
        await expect.soft(toggle).toHaveCount(1, { timeout: 2_000 });
        if ((await toggle.count()) === 0) continue;
        const row = bubble(page, ONLY_NEW);
        await row.hover();
        await page.screenshot({ path: join(dir, `${width}-${theme}-menu.png`) });
        await toggle.click();
        await expect(page.getByTestId("previous-versions")).toContainText(ONLY_OLD);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: join(dir, `${width}-${theme}-open.png`) });
        // It opened above the report, so the message's menu is now further up:
        // the reader scrolls to it, and closes from there.
        await page.mouse.move(width / 2, height / 2);
        await expect(async () => {
          await page.mouse.wheel(0, -200);
          await expect(toggle).toBeInViewport({ timeout: 500 });
        }).toPass({ timeout: 10_000 });
        await toggle.click();
        await expect(page.getByTestId("previous-version")).toHaveCount(0);
      }
    }
    await deleteTopic(request, topic.id);
  });
});
