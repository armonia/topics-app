/**
 * ink-project-drag.spec.ts: click to ink on the two gestures that need a seeded
 * project with a real folder on disk (card 95e31f9b, follow-up of 37b02528).
 *
 *   project-switch  click another project's row -> its project window is painted
 *   pane-drag       hold a pane tab over another pane -> the drop target is painted
 *
 * It does not judge: it merges its part into `test-results/ink-latency.json`
 * and `scripts/check-ink-latency.ts` compares it with `ink-budget.json`.
 *
 * @covers PERF-02
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { paneTabScopeType } from "../../client/src/lib/dndTypes";
import { createProjectSingletonPaneId } from "../../client/src/state/pane/adapters/paneConfig";
import { projectPanesKey } from "../../shared/project-keys";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir } from "./helpers/file-project";
import { installInkStall, measureInk, median, type InkSample } from "./helpers/ink";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const SAMPLES = 5;
const STALL_MS = Number(process.env.INK_STALL_MS ?? 0);
const OUT_PATH = resolve(__dirname, "../../test-results/ink-latency.json");
const stamp = Date.now();
const round1 = (n: number) => Math.round(n * 10) / 10;

/** A project is a real folder: the server refuses a window over a path that is not on disk. */
function seedFolder(name: string): string {
  const dir = canonicalTmpDir(name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/README.md`, `# ${name}\n`);
  return realpathSync(dir);
}

const tab = (paneId: string) => `[data-testid="panel-tab-bar"] [data-pane-id="${paneId}"]`;

/** A real `dragstart` on the tab, so the app holds a drag with its own payload and scope. */
async function startDrag(page: Page, selector: string, scope: string): Promise<void> {
  await page.evaluate(
    ({ selector, scopeType }) => {
      const src = document.querySelector(selector);
      if (!src) throw new Error(`no drag source at ${selector}`);
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
      if (!dt.types.includes(scopeType)) dt.setData(scopeType, "1");
      (window as unknown as { __inkDrag?: unknown }).__inkDrag = { dt, src };
    },
    { selector, scopeType: paneTabScopeType(scope) },
  );
}

/** The `dragover` on whatever is under the point: the event the probe times from. */
async function dragOverPoint(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.evaluate((at) => {
    const held = (window as unknown as { __inkDrag?: { dt: DataTransfer } }).__inkDrag;
    if (!held) throw new Error("no drag in flight");
    const el = document.elementFromPoint(at.x, at.y);
    if (!el) throw new Error("nothing under the drop point");
    el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: held.dt, clientX: at.x, clientY: at.y }));
  }, at);
}

/** Release without a drop: the drag ends, the overlay goes, the tree stays as it was. */
async function endDrag(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __inkDrag?: { dt: DataTransfer; src: Element } };
    const held = w.__inkDrag;
    if (!held) return;
    held.src.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: held.dt }));
    w.__inkDrag = undefined;
  });
}

test.describe("INK: click to ink on a seeded project", () => {
  test.describe.configure({ timeout: 240_000 });

  test("measures project switch and pane drag", async ({ page, request }, testInfo) => {
    const dirA = seedFolder(`e2e-ink-proj-a-${stamp}`);
    const dirB = seedFolder(`e2e-ink-proj-b-${stamp}`);
    const nameA = dirA.split("/").pop()!;
    const nameB = dirB.split("/").pop()!;
    const chatA = await createTopic(request, `Ink Proj Chat A ${stamp}`, { projectPath: dirA });
    const chatB = await createTopic(request, `Ink Proj Chat B ${stamp}`, { projectPath: dirB });
    try {
      await resetPaneStore(request, []);
      await seedProjectPane(request, dirA);
      await seedProjectPane(request, dirB);
      const filesPane = createProjectSingletonPaneId(dirA, "files");
      const chatPane = `chat:${chatA.id}`;
      await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(dirA)}`, {
        data: { nonChatPanes: [{ id: "files:ink-drag", type: "files", title: "Files" }], openChatTopicIds: [chatA.id], activeChatTopicId: chatA.id },
      });
      await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(dirB)}`, {
        data: { nonChatPanes: [], openChatTopicIds: [chatB.id], activeChatTopicId: chatB.id },
      });
      await goToApp(page);
      if (STALL_MS > 0) await installInkStall(page, STALL_MS);

      // project-switch: B is opened from A. Going back to A is not timed, it only resets the surface.
      const rowA = projectRow(page, nameA);
      const rowB = projectRow(page, nameB);
      await expect(rowA).toBeVisible({ timeout: 20_000 });
      await expect(rowB).toBeVisible({ timeout: 20_000 });
      const windowOf = (name: string) => page.locator(`[data-testid="project-window"][data-project-path$="${name}"]`);
      await rowA.click();
      await expect(windowOf(nameA)).toBeVisible({ timeout: 20_000 });
      const projectSwitch: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        projectSwitch.push(
          await measureInk(page, {
            gesture: "pointerdown",
            target: { selector: `[data-testid="project-window"][data-project-path$="${nameB}"]` },
            act: () => rowB.click(),
          }),
        );
        await rowA.click();
        await expect(windowOf(nameA)).toBeVisible({ timeout: 10_000 });
        await expect(windowOf(nameB)).toBeHidden({ timeout: 10_000 });
      }

      // pane-drag: the chat tab is held over the files pane's right edge, where the drop target is painted.
      const filesTab = page.locator(tab(filesPane)).first();
      await expect(filesTab).toBeVisible({ timeout: 20_000 });
      await expect(page.locator(tab(chatPane)).first()).toBeVisible({ timeout: 20_000 });
      await filesTab.click();
      const paneDrag: InkSample[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        await startDrag(page, tab(chatPane), dirA);
        const body = await page.evaluate((pid) => {
          const leaf = document.querySelector(`[data-testid="panel-tab-bar"] [data-pane-id="${pid}"]`)?.closest("[data-split-leaf]");
          if (!leaf) return null;
          const cell = leaf.getBoundingClientRect();
          const bar = leaf.querySelector('[data-testid="panel-tab-bar"]')!.getBoundingClientRect();
          const top = bar.y + bar.height;
          return { x: cell.x, y: top, width: cell.width, height: cell.height - (top - cell.y) };
        }, filesPane);
        if (!body) throw new Error("the files pane has no leaf to drop on");
        const at = { x: body.x + body.width - 10, y: body.y + body.height / 2 };
        paneDrag.push(
          await measureInk(page, {
            gesture: "dragover",
            target: { selector: "[data-grid-split-overlay]" },
            act: () => dragOverPoint(page, at),
          }),
        );
        await endDrag(page);
        await expect(page.locator("[data-grid-split-overlay]")).toHaveCount(0, { timeout: 10_000 });
      }

      const gestures: Record<string, unknown> = {};
      for (const [key, samples] of Object.entries({ "project-switch": projectSwitch, "pane-drag": paneDrag })) {
        const ms = samples.map((s) => s.ms);
        gestures[key] = {
          samples: ms.map(round1),
          frames: samples.map((s) => s.frames),
          medianMs: round1(median(ms)),
          minMs: round1(Math.min(...ms)),
          maxMs: round1(Math.max(...ms)),
        };
        expect(Math.min(...ms), `${key}: a sample measured <= 0ms, the probe is lying`).toBeGreaterThan(0);
      }
      testInfo.annotations.push({ type: "ink-gestures", description: JSON.stringify(gestures) });

      let current: { gestures?: Record<string, unknown> } = {};
      try {
        current = JSON.parse(readFileSync(OUT_PATH, "utf8"));
      } catch {
        // Nothing to merge into.
      }
      mkdirSync(resolve(__dirname, "../../test-results"), { recursive: true });
      writeFileSync(OUT_PATH, `${JSON.stringify({ ...current, gestures: { ...(current.gestures ?? {}), ...gestures } }, null, 2)}\n`);
    } finally {
      await deleteTopic(request, chatA.id).catch(() => {});
      await deleteTopic(request, chatB.id).catch(() => {});
    }
  });
});
