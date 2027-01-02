/**
 * AN MCP TOOL AND A PAGE BEING READ SAY HOW THEY GO, or that no answer has come
 * yet. For how long is said once, on the row, in whole seconds.
 *
 * The page is a real turn on the native runtime, against a page that arrives in
 * pieces. The progress of an MCP server is driven from the wire: that the engine
 * asks for it and passes it on is `turn-host-contract` and `running-note`.
 *
 * @covers CHAT-TOOL-20
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { livePhotos } from "./helpers/live-photo";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);

test.describe("a call at work", () => {
  test.describe.configure({ timeout: 90_000 });
  let fake: FakeAnthropic | null = null;
  let undoFake: (() => void) | null = null;
  let site: Server | null = null;
  let workspace = "";
  const native = async (body: { on: boolean; workspace?: string }) => (await fetch(`${E2E_BASE}/api/test/native-runtime`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json();

  test.beforeAll(async () => {
    // Silent for eight seconds, past the five its card waits to open (CHAT-TOOL-03), then 10 KB a second.
    site = createServer((_req, res) => {
      let left = 8;
      const next = () => {
        if (left-- === 0) { res.end(); return; }
        res.write("word ".repeat(2_048));
        setTimeout(next, 1_000);
      };
      setTimeout(() => { res.writeHead(200, { "content-type": "text/plain" }); next(); }, 8_000);
    });
    await new Promise<void>((resolve) => site!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/guide`;
    fake = await startFakeAnthropic({ slowpage: [{ tools: [{ name: "web_fetch", input: { url, max_chars: 100_000 } }] }] });
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "call-progress-"));
    expect(await native({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await native({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    site?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  for (const width of [390, 1440]) {
    test(`a page says how much of it has arrived, at ${width}`, async ({ page, request, chatPage }, info) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const topic = await createTopic(request, `call-progress-${width}-${Date.now()}`);
      await patchTopic(request, topic.id, { provider: "topics" });
      await resetPaneStore(request, [topic.id]);
      const photos = livePhotos(page, info, width);
      try {
        await goToApp(page);
        await page.keyboard.press("Escape");
        await openTopic(page, new RegExp(topic.name));
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

        await chatPage.sendMessage("SCEN:slowpage go");
        const fetchRow = page.locator('[data-testid^="tool-call-row-"]').first();
        const going = fetchRow.getByTestId("call-running-status");
        await photos.at("page-silent", expect(going).toHaveText("Non ha ancora risposto", { timeout: 7_500 }));
        await expect(fetchRow.getByTestId("tool-elapsed")).toHaveText(/^\d s$/, { timeout: 2_000 });
        await expect(going).toHaveText(/^Ricevuti \d+ KB$/, { timeout: 10_000 });
        // The address once, as the link; one clock.
        expect((await fetchRow.innerText()).match(/\/guide/g)).toHaveLength(1);
        await expect(fetchRow.getByRole("link", { name: /\/guide$/ })).toBeVisible();
        expect((await fetchRow.innerText()).match(/\d s\b/g)).toHaveLength(1);
        const received = async () => Number(/Ricevuti (\d+) KB/.exec(await going.innerText())?.[1] ?? 0);
        const first = await received();
        await photos.at("page-arriving", expect.poll(received, { timeout: 6_000 }).toBeGreaterThan(first));
        await expect(fetchRow).not.toContainText("[topics:");
        // In the chat, not in the preview of its row in the list.
        await expect(page.getByTestId("chat-message-list").getByText("FINE-slowpage").first()).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("call-running-status")).toHaveCount(0);
      } finally {
        await deleteTopic(request, topic.id).catch(() => {});
      }
    });

    // In a chat of its own: the window that sent a message reads its turn elsewhere than on the socket.
    test(`an MCP tool says how it goes, at ${width}`, async ({ page, request, chatPage }, info) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const topic = await createTopic(request, `mcp-progress-${width}-${Date.now()}`);
      const sessionKey = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic.sessionKey as string;
      await resetPaneStore(request, [topic.id]);
      const photos = livePhotos(page, info, width);
      try {
        const ws = await interceptWebSocket(page);
        await goToApp(page);
        await page.keyboard.press("Escape");
        const history = page.waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 }).catch(() => null);
        await openTopic(page, new RegExp(topic.name));
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
        await history;
        await expect.poll(() => ws.getByType("subscribe").some(({ direction, data }) =>
          direction === "client" && JSON.parse(data).topicIds?.includes(topic.id))).toBe(true);

        // Silent, then with its server's own words, one replacing the other.
        const id = "toolu_mcp_progress";
        const wire = (message: { type: string; [key: string]: unknown }) => ws.send({ sessionKey, topicId: topic.id, ...message });
        wire({ type: "stream:start", messageId: `mcp-progress-${width}` });
        wire({ type: "stream:tool_call", toolCall: {
          id, name: "mcp__archive__export", args: { folder: "2026" }, status: "running", startedAt: Date.now() - 40_000,
          detail: { type: "mcp", server: "archive", tool: "export", args: { folder: "2026" } },
        } });
        const row = page.getByTestId(`tool-call-row-${id}`);
        const status = row.getByTestId("call-running-status");
        await photos.at("mcp-silent", expect(status).toHaveText("Non ha ancora risposto", { timeout: 5_000 }));
        await expect(row.getByTestId("tool-elapsed")).toHaveText(/^4\d s$/);
        const partial = row.getByTestId("tool-call-partial");
        wire({ type: "stream:tool_update", toolCallId: id, partialResult: "Exporting invoices (120/480)" });
        await expect(partial).toHaveText("Exporting invoices (120/480)");
        await expect(status).toHaveCount(0);
        expect((await row.innerText()).match(/\d s\b/g)).toHaveLength(1);
        const height = async () => (await row.boundingBox())!.height;
        const before = await height();
        wire({ type: "stream:tool_update", toolCallId: id, partialResult: "Exporting invoices (260/480)" });
        await expect(partial).toHaveText("Exporting invoices (260/480)");
        expect(await height()).toBe(before);
        await photos.shot("mcp-progress");
        wire({ type: "stream:tool_result", toolCallId: id, status: "success", result: "480 invoices", endedAt: Date.now() });
        await expect(row.getByTestId("call-running-status")).toHaveCount(0);
      } finally {
        await deleteTopic(request, topic.id).catch(() => {});
      }
    });
  }
});
