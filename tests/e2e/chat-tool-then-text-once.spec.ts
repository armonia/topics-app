/**
 * A REPLY WRITTEN AFTER A TOOL CALL IS SHOWN ONCE (card d3013a9f).
 *
 * 18/12, coordinator's chat: a turn called `create_task` and then wrote its
 * answer, and the chat drew that answer twice, one copy under the other. The
 * database held one row with the text once: the double was the client's.
 *
 * Real server turns from fake CLIs that print what the real ones print: Claude
 * Code with `--include-partial-messages` (`helpers/fake-claude-tool-then-text.ts`)
 * and Codex, the coordinator's runtime, which hands the answer over whole right
 * before the turn ends (`helpers/fake-codex-tool-then-text.ts`). The answer is
 * counted in the window that sent it and in a second window watching the same
 * chat, every frame for a while once the turn is over, then after a reload, in
 * the shapes that day could have had:
 *  - the plain turn, with reasoning and a line before the tool;
 *  - the line `create_task` writes in the chat that asked
 *    (`services/card-origin-notice.ts`), written while the turn is open;
 *  - the sender's reply cut with no [DONE], or held back and delivered in one
 *    burst after the socket's frames (a fetch stream that keeps a burst back);
 *  - the watcher's socket dropping while the answer streams, in front and in
 *    a background window that draws no frame.
 *
 * @covers CHAT-LIVE-TEXT-01
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { installFakeCli, installFakeCodex } from "./helpers/fake-claude-cli";
import { goToApp, openTopic } from "./helpers";
import { cutFirstReply } from "./helpers/silent-tool-live";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { recordVideoIfAllowed, videoIfAllowed } from "./helpers/recording";

hermetic(test);
// File level: `video` forces a new worker, so it cannot sit inside a describe.
test.use({ serviceWorkers: "block", video: videoIfAllowed({ mode: "on", size: { width: 1024, height: 720 } }), viewport: { width: 1024, height: 720 } });

/** The start of the answer both fake CLIs write after their tool (keep in step with them). */
const MARK = "TOOL-THEN-TEXT";
const ANSWER = '[data-testid="message-content-assistant"]';
const TOOL_ROW = '[data-testid^="tool-call-row-"]';

interface Scene {
  name: string;
  /** What the person sends: the fake CLIs read their scene from it. */
  prompt: string;
  codex?: true;
  /** The card's line in the chat, written while the tool runs. */
  notice?: true;
  cut?: true;
  held?: true;
  /** The watcher's socket drops once the answer has started. */
  drop?: true;
  /** The watcher draws no frame from the tool to the end of the turn. */
  background?: true;
}

const SCENES: Scene[] = [
  { name: "claude, reasoning and a line before the tool", prompt: "tool then text think pre" },
  { name: "claude, the card's line written mid-turn", prompt: "tool then text", notice: true },
  { name: "claude, the sender's reply cut", prompt: "tool then text", cut: true },
  { name: "claude, the sender's reply held back", prompt: "tool then text", held: true },
  { name: "claude, the watcher's socket drops in the answer", prompt: "tool then text slow", drop: true },
  { name: "claude, the watcher in the background", prompt: "tool then text slow", drop: true, background: true },
  { name: "codex, the card's line written mid-turn", prompt: "tool then text", codex: true, notice: true },
  { name: "codex, the sender's reply held back", prompt: "tool then text", codex: true, held: true },
];

let removeCli: (() => void) | null = null;

/** How many times the answer is written in the transcript, in every frame for `ms`: the most seen. */
function mostCopies(page: Page, ms: number): Promise<number> {
  return page.evaluate(({ mark, sel, ms }) => new Promise<number>((done) => {
    let most = 0;
    const t0 = performance.now();
    const tick = () => {
      let n = 0;
      for (const el of document.querySelectorAll(sel)) n += (el.textContent ?? "").split(mark).length - 1;
      most = Math.max(most, n);
      if (performance.now() - t0 < ms) requestAnimationFrame(tick); else done(most);
    };
    requestAnimationFrame(tick);
  }), { mark: MARK, sel: ANSWER, ms });
}

async function turnOver(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const body = await (await request.get(`${E2E_BASE}/api/topics/streaming`)).json() as { sessions: Array<{ sessionKey: string }> };
    return body.sessions.length;
  }, { timeout: 30_000, message: "the turn is over on the server" }).toBe(0);
}

test.describe("a turn that calls a tool and then writes its answer", () => {
  test.describe.configure({ timeout: 120_000 });
  test.afterEach(() => { removeCli?.(); removeCli = null; });

  for (const scene of SCENES) {
    test(`shows the answer once, live and after a reload (${scene.name})`, async ({ page, request, chatPage, browser }) => {
      if (scene.codex) {
        const undo = await installFakeCodex(resolve(__dirname, "helpers/fake-codex-tool-then-text.ts"));
        removeCli = () => { void undo(); };
      } else removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-tool-then-text.ts"));
      const topic = await createTopic(request, `tool-then-text-${Date.now()}`);
      await patchTopic(request, topic.id, { provider: scene.codex ? "codex" : "claude-code" });
      const sessionKey = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic.sessionKey as string;
      const watcherContext = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1024, height: 720 }, ...recordVideoIfAllowed({ dir: test.info().outputPath("watcher-video"), size: { width: 1024, height: 720 } }) });
      const watcher = await watcherContext.newPage();
      // The watcher's sockets, to drop them; and its frames, to stop them as a background window does.
      await watcher.addInitScript(() => {
        const w = window as unknown as { __sockets: WebSocket[]; __rafPaused: boolean; __resumeRaf: () => void };
        const nativeFrameCallback = window.requestAnimationFrame.bind(window);
        const held: FrameRequestCallback[] = [];
        w.__rafPaused = false;
        w.__resumeRaf = () => { w.__rafPaused = false; for (const cb of held.splice(0)) nativeFrameCallback(cb); };
        window.requestAnimationFrame = (cb: FrameRequestCallback) => (w.__rafPaused ? (held.push(cb), -1) : nativeFrameCallback(cb));
        const Native = window.WebSocket;
        w.__sockets = [];
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); w.__sockets.push(this); }
        } as typeof WebSocket;
      });
      try {
        await resetPaneStore(request, [topic.id]);
        for (const p of [page, watcher]) {
          await goToApp(p);
          await p.keyboard.press("Escape");
          await openTopic(p, new RegExp(topic.name));
        }
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

        if (scene.cut) await cutFirstReply(page, request, sessionKey);
        if (scene.held) {
          // The whole reply reaches the page in one burst once the turn is over, the socket's frames first.
          await page.route((url) => url.pathname === "/api/chat", async (route) => {
            const response = await route.fetch({ timeout: 60_000 });
            const body = await response.body();
            await turnOver(request);
            await route.fulfill({ response, body });
          });
        }
        const gate = scene.notice ? join(mkdtempSync(join(tmpdir(), "tool-then-text-")), "go") : null;
        await chatPage.sendMessage(gate ? `${scene.prompt} hold-tool ${gate}` : scene.prompt);

        if (scene.background || gate) await expect(watcher.locator(TOOL_ROW).first()).toBeVisible({ timeout: 30_000 });
        if (scene.background) await watcher.evaluate(() => { (window as unknown as { __rafPaused: boolean }).__rafPaused = true; });
        if (gate) {
          // What `create_task` does to the chat that asked, while its call is open.
          const line = "È diventata una card: «Show the answer once». [Apri la card](/task/d3013a9f)";
          expect((await request.post(`${E2E_BASE}/api/topics/${topic.id}/system-message`, { data: { content: line } })).ok()).toBe(true);
          await expect(watcher.getByText("È diventata una card").first()).toBeVisible({ timeout: 15_000 });
          writeFileSync(gate, "");
        }
        if (scene.drop) {
          // The answer has started on the server: the watcher's socket goes and comes back.
          await expect.poll(async () => {
            const body = await (await request.get(`${E2E_BASE}/api/history/${encodeURIComponent(sessionKey)}`)).json() as { messages: Array<{ content?: string }> };
            return body.messages.some((m) => (m.content ?? "").includes("TOOL-"));
          }, { timeout: 30_000, message: "the answer has started" }).toBe(true);
          await watcher.evaluate(() => {
            for (const ws of (window as unknown as { __sockets: WebSocket[] }).__sockets) if (ws.readyState === 1 && /\/ws(\?|$)/.test(ws.url)) ws.close();
          });
        }
        await turnOver(request);
        if (scene.background) await watcher.evaluate(() => { (window as unknown as { __resumeRaf: () => void }).__resumeRaf(); });

        for (const [p, who] of [[page, "sender"], [watcher, "watcher"]] as const) {
          await expect(p.locator(ANSWER).getByText(MARK).first(), `${who}: the answer arrives`).toBeVisible({ timeout: 30_000 });
        }
        expect(await mostCopies(page, 3_000), "sender, live: copies of the answer").toBe(1);
        expect(await mostCopies(watcher, 3_000), "watcher, live: copies of the answer").toBe(1);

        for (const [p, who] of [[page, "sender"], [watcher, "watcher"]] as const) {
          await p.reload();
          await expect(p.locator(ANSWER).getByText(MARK).first(), `${who}: the answer after the reload`).toBeVisible({ timeout: 30_000 });
          expect(await mostCopies(p, 2_000), `${who}, after the reload: copies of the answer`).toBe(1);
        }
      } finally {
        await watcherContext.close();
        await deleteTopic(request, topic.id).catch(() => {});
      }
    });
  }
});
