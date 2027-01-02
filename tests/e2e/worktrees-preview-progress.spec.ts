/**
 * THE CLEANUP PREVIEW WHILE THE SERVER IS STILL WORKING (openspec worktrees).
 *
 * The server is faked: a first answer with a folder not judged yet and a `run`,
 * then, once the test lets it, the finished plan.
 *
 * @covers WORKTREE-25
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const entry = (name: string, judging: boolean) => ({
  absPath: `/work/app/${name}`, projectId: "p", projectName: "app", rowId: name, cls: "tracked",
  rootAction: "judge", plannedAction: judging ? null : "reap", reason: "", bytes: null, from: null,
  ...(judging ? { judging: true } : {}),
});

test("WORKTREE-25: the folders show at once and their verdicts fill in", async ({ page }) => {
  let finished = false;
  const followed: string[] = [];
  await page.route("**/api/worktrees/gc/plan*", async (route) => {
    const run = new URL(route.request().url()).searchParams.get("run");
    if (run) followed.push(run);
    const plan = finished
      ? { entries: [entry("first", false), entry("second", false)], foreignCount: 0, scanMs: 1, overCap: [] }
      : { entries: [entry("first", false), entry("second", true)], foreignCount: 0, scanMs: 1, overCap: [], pending: 1, run: 7 };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ plan }) });
  });
  await goToApp(page);
  await page.evaluate(() => {
    window.location.hash = "#impostazioni/agents/worktrees";
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
  });
  await page.getByTestId("worktrees-preview-open").click();
  const lines = page.getByTestId("worktrees-preview-line");
  const working = page.getByTestId("worktrees-preview-working");
  await expect(lines).toHaveCount(2);
  await expect(working).toContainText("1");
  await page.screenshot({ path: test.info().outputPath("preview-working.png") });
  finished = true;
  await expect(working).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("preview-done.png") });
  expect(followed).toContain("7");
});
