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
 * stopped through `stop_agent`'s route, its parent archived through the
 * archive door. Staged: the hourly sweep is run now (`/api/test/sweep-ended-children`).
 *
 * @covers SUBAGENT-32
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { archiveTopic, deleteTopic } from "./helpers/api-fixtures";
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
  fake = await startFakeAnthropic({ kidlong: [{ text: "LONG-REPORT working", holdMs: 140_000 }] });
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

test("a stopped child whose parent was archived leaves the sidebar on the sweep", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "SUBAGENT-32" });
  const parent = await nativeTopic(request, "ended-child-parent");
  const list = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
  const { topics } = (await list.json()) as { topics: Record<string, { sessionKey: string }> };
  const sessionKey = topics[parent.id]?.sessionKey ?? "";
  expect(sessionKey).toBeTruthy();

  const spawned = await request.post(`${E2E_BASE}/api/sessions/${encode(sessionKey)}/agents/spawn`, {
    headers: daemonAuthHeaders(),
    data: { prompt: "SCEN:kidlong work for a long time", name: CHILD_NAME, runtime: "topics" },
  });
  expect(spawned.ok(), await spawned.text()).toBe(true);
  const { agentId } = (await spawned.json()) as { agentId: string };
  let childTopicId = "";

  try {
    await openChat(page, parent.name);
    // The child is stopped by its parent: over, but its chat stays to be read.
    await request.post(`${E2E_BASE}/api/sessions/${encode(sessionKey)}/agents/${agentId}/stop`, { headers: daemonAuthHeaders() });
    await expect.poll(async () => {
      const res = await request.get(`${E2E_BASE}/api/topics`);
      const all = (await res.json()) as { topics: Record<string, { id: string; name: string; archived?: boolean }> };
      childTopicId = Object.values(all.topics).find((t) => t.name === CHILD_NAME && !t.archived)?.id ?? "";
      return childTopicId;
    }, { timeout: 30_000 }).not.toBe("");

    // The parent is archived: the ended child floats as a loose row of its own.
    await archiveTopic(request, parent.id);
    const childRow = page.getByRole("treeitem", { name: new RegExp(CHILD_NAME) }).first();
    await expect(childRow, "the ended child is not in the sidebar before the sweep").toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("before-sweep-1440.png") });

    const swept = await request.post(`${E2E_BASE}/api/test/sweep-ended-children`);
    expect(swept.ok(), await swept.text()).toBe(true);
    expect(((await swept.json()) as { archived: number }).archived).toBeGreaterThanOrEqual(1);
    await expect(childRow, "the ended child still hangs in the sidebar").toHaveCount(0, { timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("after-sweep-1440.png") });
  } finally {
    await request.post(`${E2E_BASE}/api/sessions/${encode(sessionKey)}/agents/${agentId}/stop`, { headers: daemonAuthHeaders() }).catch(() => {});
    if (childTopicId) await deleteTopic(request, childTopicId).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
  }
});
