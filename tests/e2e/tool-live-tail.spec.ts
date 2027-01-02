/**
 * THE ROW OF A LONG COMMAND SHOWS ITS LAST LINES WHILE IT RUNS.
 *
 * Tool UX review of 23/09, finding 7: a `bash` at p90 lasts 65-115 s, and for
 * all that time its row showed a spinner and `$ command`. Nothing said whether
 * it was working, stuck on a prompt or failing at test 3 of 400. Where a
 * partial did reach the client (`stream:tool_update`), a row with a typed
 * `shell` detail and no `output` ignored it and the card showed nothing.
 *
 * Driven from the wire, not from a local send: `handleStreamEvent` drops the
 * session's frames in a window that owns the turn's SSE (only the exceptions of
 * `senderAlsoSees.ts` pass), so this is the window watching a turn another one
 * started. The frames have the shapes the server sends: a `shell` detail with
 * no output at `stream:tool_call`, the whole current tail in each
 * `stream:tool_update`, and the final output inside `detail` at
 * `stream:tool_result`.
 *
 * The second test is the other half of the delivery (CHAT-TOOL-09): a partial
 * that lands AFTER the result must not write on the closed row. In the window
 * you sent from that order is real, the result on the SSE and the partial on
 * WS; here it is played on one socket, which reaches the same guard in
 * `flushToolUpdates`.
 *
 * The third is the reopen (CHAT-TOOL-11): a socket that opens mid-command
 * (a reconnect, a pane mounting, a reload) gets `stream:catchup`, whose blocks
 * replace the bubble's. Built from the database row, that frame carried the
 * running shell without its output, and the tail vanished until the command
 * printed again (diagnosis of 04/10: three lines before, none after). The
 * server now puts the live tail in the frame; the window also keeps the tail
 * it shows when a frame comes without one, which is what is played here.
 */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures/test-fixtures";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/** `r1` … `rN`, one per line, as a command prints them. */
function numbered(n: number, from = 1): string[] {
  return Array.from({ length: n - from + 1 }, (_, i) => `r${from + i}`);
}

/**
 * The topic open in a window that did not send the turn, with the socket ready
 * to inject: the history has landed and the topic is subscribed.
 */
async function watchTopic(page: Page, messageInput: Locator, topicName: string, topicId: string) {
  const ws = await interceptWebSocket(page);
  await goToApp(page);
  await page.keyboard.press("Escape");
  // The history lands after the topic opens and rewrites the session's
  // messages: a frame injected before it would be wiped.
  const history = page
    .waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 })
    .catch(() => null);
  await openTopic(page, new RegExp(topicName));
  await messageInput.waitFor({ state: "visible", timeout: 15_000 });
  await history;
  await expect.poll(() => ws.getByType("subscribe").some(({ direction, data }) =>
    direction === "client" && JSON.parse(data).topicIds?.includes(topicId))).toBe(true);
  return ws;
}

/**
 * The body that opened by itself stays until its turn ends (CHAT-TOOL-03): a
 * person's first click closes it, the next one opens the whole card.
 */
async function openWholeCard(row: Locator) {
  const head = row.getByRole("button").first();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  await head.click();
  await expect(row.getByTestId("tool-call-args")).toHaveCount(0, { timeout: 10_000 });
  await head.click();
}

test.describe("Running tail of a long command", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeAll(async ({ request }) => {
    topicName = `live-tail-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    // The server assigns the session key: reading it back makes a change of
    // convention fail loudly here instead of injecting frames nobody collects.
    const body = await (await request.get(`/api/topics`, { ignoreHTTPSErrors: true })).json();
    const found = (body.topics ?? {})[topicId];
    if (!found?.sessionKey) throw new Error("the topic has no sessionKey: the frames cannot be injected");
    sessionKey = found.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("the tail follows the command, then makes way for the result", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-08" });
    const ws = await watchTopic(page, chatPage.messageInput, topicName, topicId);

    const messageId = `live-tail-${Date.now()}`;
    const toolCallId = "toolu_live_tail_e2e";
    const command = "bun test";
    ws.send({ type: "stream:start", sessionKey, topicId, messageId });
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      toolCall: { id: toolCallId, name: "Bash", args: { command }, status: "running", detail: { type: "shell", command } },
    });
    const row = page.getByTestId(`tool-call-row-${toolCallId}`);
    await expect(row).toHaveAttribute("data-status", "running", { timeout: 10_000 });

    const tail = row.getByTestId("shell-running-tail");
    const tailLines = tail.getByTestId("shell-running-tail-line");

    // Twelve lines: the body opens by itself and shows the last eight, with
    // the notice that more sits above them.
    ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId, partialResult: numbered(12).join("\n") });
    await expect(tail).toBeVisible({ timeout: 10_000 });
    await expect(tailLines).toHaveText(numbered(12, 5));
    await expect(tail).toContainText("Sopra c'è altro output");

    // The whole tail again, longer: the lines follow, the height does not grow.
    ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId, partialResult: numbered(20).join("\n") });
    await expect(tailLines).toHaveText(numbered(20, 13));
    await row.screenshot({ path: test.info().outputPath("running-tail.png") });

    const finalOutput = "400 pass\n0 fail";
    ws.send({
      type: "stream:tool_result",
      sessionKey,
      topicId,
      toolCallId,
      status: "success",
      result: finalOutput,
      detail: { type: "shell", command, output: finalOutput, exitCode: 0 },
    });
    await expect(row).toHaveAttribute("data-status", "success", { timeout: 10_000 });
    // The command is over and its turn is not: the same box says the result.
    await expect(tailLines).toHaveText(["400 pass", "0 fail"]);

    await openWholeCard(row);
    const result = row.getByTestId("tool-call-result");
    await expect(result).toContainText("400 pass");
    await expect(result).toContainText("0 fail");
    await expect(tail).toHaveCount(0);

    ws.send({ type: "stream:end", sessionKey, topicId, messageId });
  });

  test("a partial that arrives after the result does not overwrite it", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-09" });
    const ws = await watchTopic(page, chatPage.messageInput, topicName, topicId);

    const messageId = `live-tail-late-${Date.now()}`;
    const toolCallId = "toolu_live_tail_late_e2e";
    const command = "bun test";
    const partial = numbered(20).join("\n");
    const finalOutput = "400 pass\n0 fail";
    ws.send({ type: "stream:start", sessionKey, topicId, messageId });
    // No typed detail, as the row comes off the SSE in the window you sent
    // from: the card takes its output from `result`, the very field a late
    // partial would overwrite.
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      toolCall: { id: toolCallId, name: "Bash", args: { command }, status: "running" },
    });
    const row = page.getByTestId(`tool-call-row-${toolCallId}`);
    await expect(row).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId, partialResult: partial });
    await expect(row.getByTestId("shell-running-tail-line")).toHaveText(numbered(20, 13), { timeout: 10_000 });

    ws.send({ type: "stream:tool_result", sessionKey, topicId, toolCallId, status: "success", result: finalOutput });
    await expect(row).toHaveAttribute("data-status", "success", { timeout: 10_000 });
    await openWholeCard(row);
    const result = row.getByTestId("tool-call-result");
    await expect(result).toContainText("400 pass");

    // The partial that was still on the wire. The next row's call is the
    // sync point: every frame that is not a `tool_update` first applies the
    // partials still queued, so once that row is painted this one has been
    // written, or refused.
    ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId, partialResult: partial });
    const nextId = "toolu_live_tail_next_e2e";
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      toolCall: { id: nextId, name: "Bash", args: { command: "ls" }, status: "running" },
    });
    await expect(page.getByTestId(`tool-call-row-${nextId}`)).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    await expect(row).toHaveAttribute("data-status", "success");
    await expect(result).toContainText("400 pass");
    await expect(result).toContainText("0 fail");
    await expect(result).not.toContainText("r20");
    await expect(row.getByTestId("shell-running-tail")).toHaveCount(0);

    ws.send({ type: "stream:end", sessionKey, topicId, messageId });
  });

  test("a catch-up without the tail does not wipe the lines on screen, and one with a tail updates them", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-11" });
    const ws = await watchTopic(page, chatPage.messageInput, topicName, topicId);

    const messageId = `live-tail-catchup-${Date.now()}`;
    const toolCallId = "toolu_live_tail_catchup_e2e";
    const command = "bun test";
    const running = { id: toolCallId, name: "Bash", args: { command }, status: "running", startedAt: Date.now(), detail: { type: "shell", command } };
    ws.send({ type: "stream:start", sessionKey, topicId, messageId });
    ws.send({ type: "stream:tool_call", sessionKey, topicId, toolCall: running, messageId });
    const row = page.getByTestId(`tool-call-row-${toolCallId}`);
    await expect(row).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId, partialResult: "test 1 ok\ntest 2 ok\ntest 3 ok" });
    const tailLines = row.getByTestId("shell-running-tail-line");
    await expect(tailLines).toHaveText(["test 1 ok", "test 2 ok", "test 3 ok"], { timeout: 10_000 });

    // The socket reopens: the turn comes back as the database row has it.
    ws.send({ type: "stream:catchup", sessionKey, topicId, messageId, content: "", thinking: "", isThinking: false, blocks: [{ kind: "tool", toolCall: running }] });
    // The next frame is the sync point: once its row is painted, the catch-up before it has been applied.
    const nextId = "toolu_live_tail_catchup_next_e2e";
    ws.send({ type: "stream:tool_call", sessionKey, topicId, toolCall: { id: nextId, name: "Bash", args: { command: "ls" }, status: "running" }, messageId });
    await expect(page.getByTestId(`tool-call-row-${nextId}`)).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    await expect(row).toHaveAttribute("data-status", "running");
    await expect(tailLines).toHaveText(["test 1 ok", "test 2 ok", "test 3 ok"]);
    await row.screenshot({ path: test.info().outputPath("tail-after-catchup.png") });

    // A catch-up that carries the tail, as the server builds it now, wins.
    ws.send({ type: "stream:catchup", sessionKey, topicId, messageId, content: "", thinking: "", isThinking: false, blocks: [{ kind: "tool", toolCall: { ...running, result: "test 1 ok\ntest 2 ok\ntest 3 ok\ntest 4 ok" } }] });
    await expect(tailLines).toHaveText(["test 1 ok", "test 2 ok", "test 3 ok", "test 4 ok"], { timeout: 10_000 });

    ws.send({ type: "stream:end", sessionKey, topicId, messageId });
  });
});
