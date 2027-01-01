/**
 * «ANSWER» LEADS TO THE PERMISSION THAT STOPS THE AGENT (CHAT-WORK-02).
 *
 * The request is a row of the conversation, and a chat scrolled far above does
 * not even have it on the page: the button used to put the caret in the field,
 * where nothing one writes grants or refuses anything. It lands on the request,
 * and not on one of its buttons: an Enter pressed by habit grants nothing.
 *
 * @covers CHAT-WORK-02
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);
test.setTimeout(90_000);

const NAME = "Pubblica il listino nuovo";
const CALL = "perm-1";
const LONG = "Ho ricontrollato le foto, i prezzi e le taglie.\n\n".repeat(6);

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`the button leads to the request, drawn or not: ${width}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    const { id } = await createTopic(request, NAME, { provider: "topics" });
    const sessionKey = `topic:${id.slice(0, 8)}`;
    let parentId: string | undefined;
    for (let i = 0; i < 40; i++) {
      parentId = (await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: i % 2 ? `La scheda ${i} è a posto.\n\n${LONG}` : `Come va la scheda ${i + 1}?`, parentId, timestamp: new Date(Date.now() - 200_000 + i * 1_000).toISOString() })).id;
    }
    await resetPaneStore(request, [id]);
    // The bench's server never opened this turn: without its word the window would take it for over.
    await page.route("**/api/topics/streaming", (r) => r.fulfill({ json: { sessions: [{ topicId: id, sessionKey, state: "waiting" }] } }));
    const decisions: string[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && /permission/.test(r.url())) decisions.push(r.url()); });
    const ws = await interceptWebSocket(page);
    const send = (frame: Record<string, unknown>) => ws.send({ sessionKey, topicId: id, messageId: "m-permission", ...frame } as never);
    try {
      await page.goto(`/?topic=${id}`);
      const last = page.getByTestId("chat-message-list").getByText("La scheda 39 è a posto.").last();
      if (!(await last.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false))) await page.getByRole("treeitem", { name: new RegExp(NAME) }).first().click();
      await expect(last).toBeVisible({ timeout: 20_000 });
      send({ type: "stream:start" });
      send({ type: "stream:tool_call", toolCall: { id: CALL, name: "mcp__shop__publish", args: { list: "2027" }, status: "running" } });
      send({ type: "stream:tool_permission_required", toolCallId: CALL, request: { toolName: "mcp__shop__publish", input: { list: "2027" }, requestedAt: Date.now() } });
      const asked = page.getByTestId(`tool-permission-${CALL}`);
      await expect(asked).toBeVisible({ timeout: 15_000 });
      const answer = page.getByTestId("chat-standing-answer").filter({ visible: true });
      const list = page.getByTestId("chat-message-list").filter({ visible: true });
      const landed = async (what: string) => {
        await answer.click();
        // By habit, before the eye is there: the request may not even be drawn yet.
        await page.keyboard.press("Enter");
        await expect(asked, what).toBeInViewport({ ratio: 0.98 });
        await expect(asked, `${what}: the focus is on the request, not on a button`).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(asked, `${what}: Enter grants nothing`).toBeVisible();
        expect(decisions, `${what}: nothing was decided`).toEqual([]);
      };
      await landed("already drawn");
      // By hand, to the top: the row leaves the page.
      await list.hover();
      await expect.poll(async () => { await page.mouse.wheel(0, -4_000); return asked.count(); }, { timeout: 20_000 }).toBe(0);
      await landed("not drawn any more");
      await page.screenshot({ path: test.info().outputPath(`answer-permission-${width}.png`) });
    } finally {
      await deleteTopic(request, id).catch(() => {});
    }
  });
}
