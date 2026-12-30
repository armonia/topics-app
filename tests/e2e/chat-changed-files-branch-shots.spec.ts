/**
 * chat-changed-files-branch-shots.spec.ts - the strip of a chat bound to a
 * worktree, drawn for the reviewer at desktop and phone width.
 *
 * The other strip specs use a topic without a worktree, so they only ever show
 * the "since the start of the turn" wording. Here the topic sits on a real
 * worktree born from main and bound to a card: the summary must name the branch
 * and its base, and the Merge / Discard actions must be there. The shots land in
 * test-results (the `e2e-screens` artifact of the CI run).
 *
 * @covers CHAT-USAB-08
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { seedMessage } from "./helpers/seed-messages";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectIdForPath } from "../../shared/board";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { openChatWork } from "./helpers/chat-work";

hermetic(test);

const API = `${E2E_BASE}/api`;
const REPO = canonicalTmpDir("topics-e2e-strip-branch");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.email=e2e@test", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

test.describe("the strip of a chat on a worktree", () => {
  test.describe.configure({ timeout: 120_000 });
  let topicId: string | null = null;

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
    removeTmpDir(REPO);
  });

  test("names the branch and its base, offers Merge and Discard, at 1440 and 390", async ({ page, request }, testInfo) => {
    mkdirSync(REPO, { recursive: true });
    writeFileSync(`${REPO}/a.txt`, "uno\ndue\n");
    git(REPO, ["init", "-q", "-b", "main"]);
    git(REPO, ["add", "-A"]);
    git(REPO, ["commit", "-q", "-m", "init"]);

    const projectRes = await request.post(`${API}/projects`, { data: { name: `e2e-strip-branch-${Date.now()}`, path: REPO } });
    expect(projectRes.ok()).toBe(true);
    const project = (await projectRes.json()) as { id: string };
    const created = await request.post(`${API}/worktrees`, { data: { project_id: project.id, mode: "branch", base_ref: "main" } });
    expect(created.status()).toBe(202);
    const wtId = ((await created.json()) as { id: string }).id;
    let wt: { status: string; absPath: string } | null = null;
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
      const got = await request.get(`${API}/worktrees/${wtId}`);
      if (got.ok()) {
        const row = (await got.json()) as { status: string; absPath: string };
        if (row.status === "ready") { wt = row; break; }
        if (row.status !== "pending") throw new Error(`worktree not ready: ${row.status}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!wt) throw new Error("worktree never ready");
    writeFileSync(`${wt.absPath}/a.txt`, "uno\nDUE\n");
    writeFileSync(`${wt.absPath}/b.txt`, "nuovo\n");
    git(wt.absPath, ["add", "-A"]);
    git(wt.absPath, ["commit", "-q", "-m", "the work"]);

    const topic = await createTopic(request, `strip-branch-${Date.now()}`, { projectPath: REPO });
    topicId = topic.id;
    expect((await request.patch(`${API}/topics/${topic.id}`, { data: { worktreeId: wtId } })).ok()).toBe(true);
    // The strip lists what the chat's tool calls wrote.
    const keyRes = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const sessionKey = ((await keyRes.json()) as { topics: Record<string, { sessionKey: string }> }).topics[topic.id]?.sessionKey;
    if (!sessionKey) throw new Error("topic has no sessionKey");
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "done",
      toolCalls: [
        { id: `w0-${topic.id}`, name: "Edit", args: { file_path: `${wt.absPath}/a.txt` }, status: "success" },
        { id: `w1-${topic.id}`, name: "Write", args: { file_path: `${wt.absPath}/b.txt` }, status: "success" },
      ],
    });
    const task = await request.post(`${API}/boards/${projectIdForPath(REPO)}/tasks`, { data: { text: "Strip on a worktree", status: "todo" } });
    expect(task.ok()).toBe(true);
    const taskId = ((await task.json()) as { id: string }).id;
    expect((await request.post(`${API}/test/tasks/${taskId}/bind-topic`, { data: { topicId: topic.id } })).ok()).toBe(true);
    await resetPaneStore(request, [topic.id]);

    for (const [name, width, height] of [["1440", 1440, 900], ["390", 390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect((await page.goto(`/tab/chat/${topic.id}`))?.status()).toBe(200);
      await openChatWork(page);
      const summary = page.getByTestId("chat-changes-summary");
      await expect(summary).toContainText("main", { timeout: 20_000 });
      await expect(page.getByTestId("chat-changes-merge")).toContainText("main");
      await expect(page.getByTestId("chat-changes-discard")).toBeVisible();
      await expect(page.getByTestId("chat-changes-see-diff")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`strip-branch-${name}-closed.png`) });
      await page.getByTestId("chat-changes-chip").click();
      const panel = page.getByTestId("chat-changes-panel");
      await expect(panel).toBeVisible();
      // Wait for the file rows, so the shot is not taken on the loading line.
      await expect(panel.getByText("b.txt").first()).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByText("a.txt").first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`strip-branch-${name}-open.png`) });
      // Opening a file from the list makes it a tab: shot taken after the click.
      await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-file", { detail: { path: p } })), `${wt.absPath}/b.txt`);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({ path: testInfo.outputPath(`strip-branch-${name}-file-tab.png`) });
    }
  });
});
