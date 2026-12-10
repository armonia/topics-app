/**
 * AN ENDED SUB-AGENT DOES NOT HANG IN THE SIDEBAR (10/12).
 *
 * Seen live: 122 chats of sub-agents that were over (failed, stopped, lost)
 * stayed in the sidebar for days, 82 of them as loose top-level rows because
 * the chat that spawned them had been archived. Only a child whose turn
 * completed was ever archived. The sweep (SUBAGENT-32) archives an ended
 * child's chat once its parent's chat is archived or 24 hours after it ended.
 *
 * Real pieces: a native child spawned through the route `spawn_agent` calls,
 * whose short turn ends on the native runtime with a fake model, its chat
 * reopened through the unarchive door. Staged: the hourly sweep is run now, 25 hours
 * ahead (`/api/test/sweep-ended-children`).
 *
 * @covers SUBAGENT-32
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTopic, unarchiveTopic } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME, daemonAuthHeaders } from "./helpers/test-server";
import { nativeRuntime, nativeTopic, openChat } from "./helpers/turn-end-sampler";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 150_000 });

const encode = encodeURIComponent;
const CHILD_NAME = `E2E figlio finito ${Date.now()}`;

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let workspace = "";

test.beforeAll(async () => {
  fake = await startFakeAnthropic({ kiddone: [{ text: "DONE-REPORT finished" }] });
  undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
  workspace = mkdtempSync(join(tmpdir(), "subagent-ended-sidebar-"));
  expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
});

test.afterAll(async () => {
  await nativeRuntime({ on: false }).catch(() => {});
  undoFake?.();
  await fake?.close();
  if (workspace) rmSync(workspace, { recursive: true, force: true });
});

test("an ended child whose parent was archived leaves the sidebar on the sweep", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "SUBAGENT-32" });
  const parent = await nativeTopic(request, "ended-child-parent");
  const list = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
  const { topics } = (await list.json()) as { topics: Record<string, { sessionKey: string }> };
  const sessionKey = topics[parent.id]?.sessionKey ?? "";
  expect(sessionKey).toBeTruthy();

  const spawned = await request.post(`${E2E_BASE}/api/sessions/${encode(sessionKey)}/agents/spawn`, {
    headers: daemonAuthHeaders(),
    data: { prompt: "SCEN:kiddone a short task", name: CHILD_NAME, runtime: "topics" },
  });
  expect(spawned.ok(), await spawned.text()).toBe(true);
  const { agentId } = (await spawned.json()) as { agentId: string };
  let childTopicId = "";

  try {
    await openChat(page, parent.name);
    // The child's short turn completes and its chat is archived; a person
    // opens it again to read it. Over, back in view: the shape that hung.
    await expect.poll(async () => {
      const res = await request.get(`${E2E_BASE}/api/topics`);
      const all = (await res.json()) as { topics: Record<string, { id: string; archived?: boolean }> };
      // Archived chats may be left out of the list: absent counts as archived.
      return all.topics[agentId]?.archived !== false;
    }, { timeout: 30_000 }).toBe(true);
    childTopicId = agentId;
    await unarchiveTopic(request, childTopicId);

    // A day later nobody came back to it: it still hangs under its parent.
    await page.reload();
    const parentRow = page.getByRole("treeitem", { name: new RegExp(parent.name) }).first();
    const toggle = parentRow.getByTestId("subagents-accordion");
    await expect(toggle, "the ended child is not under its parent before the sweep").toBeVisible({ timeout: 15_000 });
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const childRow = page.getByRole("treeitem", { name: new RegExp(CHILD_NAME) }).first();
    await expect(childRow).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("before-sweep-1440.png") });

    const swept = await request.post(`${E2E_BASE}/api/test/sweep-ended-children`, { data: { aheadMs: 25 * 60 * 60_000 } });
    expect(swept.ok(), await swept.text()).toBe(true);
    expect(((await swept.json()) as { archived: number }).archived).toBeGreaterThanOrEqual(1);
    await expect(childRow, "the ended child still hangs in the sidebar").toHaveCount(0, { timeout: 15_000 });
    await expect(toggle, "the parent still offers sub-agents it no longer has").toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("after-sweep-1440.png") });
  } finally {
    await request.post(`${E2E_BASE}/api/sessions/${encode(sessionKey)}/agents/${agentId}/stop`, { headers: daemonAuthHeaders() }).catch(() => {});
    if (childTopicId) await deleteTopic(request, childTopicId).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
  }
});
