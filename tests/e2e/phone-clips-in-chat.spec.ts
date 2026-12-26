/**
 * A clip in a chat, on a phone: a player, stopped and muted, that moves nothing
 * when it loads; and one row, the same for every media, when its file is gone.
 *
 * Runs on Chromium and on WebKit. The WebKit of Playwright has no video decoder
 * (`NotSupportedError` on any clip): there the player is held on its element by
 * swallowing that error, and what is read is what the app wrote on it. The
 * frame it paints on an iPhone was read on the simulator.
 *
 * @covers MEDIA-06
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { removeTmpDir } from "./helpers/file-project";
import { E2E_BASE, E2E_DATA_DIR, canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const APP_DATA = join(E2E_DATA_DIR, ".app-data");
const MEDIA_DIR = join(APP_DATA, "media", "phone-clips");
const CLEANUP_LOG = join(APP_DATA, "media-cleanup-log.json");
const PROJECT_ID = boardIdFor(`${canonicalTmpRoot()}/e2e-phone-clips-${Date.now()}`);
const file = (name: string) => join(MEDIA_DIR, name);
const fixture = (name: string) => join(__dirname, "fixtures", "video", name);

const topics: string[] = [];
let taskId = "";

test.beforeAll(() => {
  mkdirSync(MEDIA_DIR, { recursive: true });
  copyFileSync(fixture("clip.webm"), file("recording.webm"));
  copyFileSync(fixture("clip-vp9.mp4"), file("walk.mp4"));
  copyFileSync(fixture("voice.webm"), file("note.webm"));
  copyFileSync(fixture("clip-vp9.webm"), file("vp9.webm"));
  // A codec no engine has, in a file whose header is sound.
  const odd = readFileSync(fixture("clip-h264.mp4"));
  odd.write("zzzz", odd.indexOf("avc1", odd.indexOf("stsd")), "latin1");
  writeFileSync(file("odd.mp4"), odd);
});

test.afterAll(async ({ request }) => {
  for (const id of topics) await deleteTopic(request, id).catch(() => {});
  if (taskId) await deleteTask(request, PROJECT_ID, taskId).catch(() => {});
  if (existsSync(CLEANUP_LOG)) unlinkSync(CLEANUP_LOG);
  removeTmpDir(MEDIA_DIR);
});

/** Opens, with a finger, a chat holding this one answer. */
async function openAnswer(page: Page, request: APIRequestContext, text: string): Promise<Locator> {
  const name = `clips-${topics.length}-${Date.now()}`;
  const topic = await createTopic(request, name);
  topics.push(topic.id);
  const row = await request.post(`${E2E_BASE}/api/test/topics/${topic.id}/session-row`, {
    data: { role: "assistant", content: text, blocks: [{ kind: "text", text }] },
  });
  expect(row.ok()).toBe(true);
  await resetPaneStore(request, [topic.id]);
  await page.addInitScript((id) => localStorage.setItem("pane-store-focused-id", id), topic.id);
  await goToApp(page);
  const answer = page.getByTestId("message-content-assistant").first();
  const sidebarRow = page.locator("[data-sidebar]").getByText(name, { exact: true }).first();
  await expect(answer.or(sidebarRow).first()).toBeVisible({ timeout: 20_000 });
  if (await sidebarRow.isVisible()) await sidebarRow.tap();
  await expect(answer).toBeVisible({ timeout: 20_000 });
  return answer;
}

/** Keeps the player on screen on an engine with no decoder: see the header. */
async function withoutDecoder(page: Page, browserName: string): Promise<void> {
  if (browserName !== "webkit") return;
  await page.addInitScript(() => {
    window.addEventListener("error", (e) => { if (e.target instanceof HTMLVideoElement) e.stopImmediatePropagation(); }, true);
  });
}

/** What a person gets from the element: is it a stopped, silent player with its first frame asked for? */
const read = (clip: Locator) => clip.evaluate((v: HTMLVideoElement) => ({
  paused: v.paused, muted: v.muted, controls: v.controls, inline: v.playsInline, autoplay: v.autoplay, firstFrame: v.src.endsWith("#t=0.001"),
}));
const STOPPED = { paused: true, muted: true, controls: true, inline: true, autoplay: false, firstFrame: true };

/** Different colours in the picture on screen: a blank player has one. */
const colorCount = (clip: Locator) => clip.evaluate((v: HTMLVideoElement) => {
  if (v.readyState < 2) return 0;
  const canvas = document.createElement("canvas");
  canvas.width = 24; canvas.height = 16;
  const c = canvas.getContext("2d")!;
  c.drawImage(v, 0, 0, 24, 16);
  const d = c.getImageData(0, 0, 24, 16).data;
  const seen = new Set<number>();
  for (let i = 0; i < d.length; i += 4) seen.add((d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!);
  return seen.size;
});

for (const name of ["recording.webm", "walk.mp4"]) {
  test(`an attached ${name} is a stopped player as wide as the column, and moves nothing when it loads`, async ({ page, request, browserName }) => {
    await withoutDecoder(page, browserName);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    if (browserName === "chromium") {
      await page.route((url) => url.pathname === "/api/media" && url.search.includes(name), async (route) => { await held; await route.continue(); });
    }
    const answer = await openAnswer(page, request, `Here it is.\nMEDIA:${file(name)}\nThe line under the clip.`);
    const clip = answer.getByTestId("media-video");
    await expect(clip).toBeVisible({ timeout: 15_000 });
    await expect(answer.locator("audio, [data-testid='media-file']")).toHaveCount(0);
    expect(await read(clip)).toEqual(STOPPED);

    const box = (await clip.boundingBox())!;
    expect(box.width).toBeGreaterThan(330);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const ratio = name.endsWith("webm") ? 96 / 64 : 320 / 180;
    expect(box.width / box.height).toBeCloseTo(ratio, 1);

    const under = answer.getByText("The line under the clip.");
    const before = (await under.boundingBox())!.y;
    release();
    if (browserName === "chromium") await expect.poll(() => colorCount(clip), { timeout: 15_000 }).toBeGreaterThan(4);
    expect((await under.boundingBox())!.y).toBe(before);
    expect((await clip.boundingBox())!.height).toBe(box.height);
    expect((await read(clip)).paused).toBe(true);
  });
}

test("a clip named by a link or by the image syntax is the same player", async ({ page, request, browserName }) => {
  await withoutDecoder(page, browserName);
  const answer = await openAnswer(page, request, `Watch [the walk](${file("walk.mp4")}) first.\n\n![the recording](${file("recording.webm")})`);
  const clips = answer.getByTestId("media-video");
  await expect(clips).toHaveCount(2, { timeout: 15_000 });
  for (const clip of await clips.all()) {
    expect(await read(clip)).toEqual(STOPPED);
    expect((await clip.boundingBox())!.width).toBeGreaterThan(330);
    if (browserName === "chromium") await expect.poll(() => colorCount(clip), { timeout: 15_000 }).toBeGreaterThan(4);
  }
  await expect(answer).toContainText("Watch the walk");
  await expect(answer.locator("a, img")).toHaveCount(0);
});

test("a webm with no picture stays a sound", async ({ page, request }) => {
  const answer = await openAnswer(page, request, `The note.\nMEDIA:${file("note.webm")}`);
  await expect(answer.locator("audio")).toHaveCount(1, { timeout: 15_000 });
  await expect(answer.locator("video")).toHaveCount(0);
});

test("a file that is gone says so in one row, whatever it was, and offers nothing to press", async ({ page, request }) => {
  writeFileSync(CLEANUP_LOG, JSON.stringify({ removed: { [file("cleaned.mp4")]: "2026-12-20T12:00:00.000Z" }, runs: [] }));
  const gone = ["shot.png", "lost.mp4", "lost.webm", "report.pdf", "cleaned.mp4", "lost.mp3"];
  const answer = await openAnswer(page, request, `Here:\n${gone.map((n) => `MEDIA:${file(n)}`).join("\n")}\n\nand [a link](${file("linked.mp4")})`);
  const rows = answer.getByTestId("media-missing");
  await expect(rows).toHaveCount(gone.length + 1, { timeout: 15_000 });
  for (const [i, name] of [...gone, "linked.mp4"].entries()) {
    await expect(rows.nth(i)).toContainText(name);
    await expect(rows.nth(i)).toContainText(/Il file non c'è più|The file is gone/);
  }
  await expect(rows.nth(4)).toContainText(/pulizia del 20 dicembre 2026|cleanup of December 20, 2026/);
  await expect(answer.locator("a, button, video, audio, img")).toHaveCount(0);
});

/** What an engine does with a codec it does not have: it reports the error, or it waits for a frame forever. */
for (const [name, how] of [["odd.mp4", "the player reports it"], ["vp9.webm", "the engine has no VP9 and says nothing"]] as const) {
  test(`a clip this device cannot play says so, and can still be opened or downloaded: ${how}`, async ({ page, request, browserName }) => {
    if (name === "vp9.webm") {
      // The answer of the iOS simulator.
      await page.addInitScript(() => {
        const real = HTMLMediaElement.prototype.canPlayType;
        HTMLMediaElement.prototype.canPlayType = function (type) { return type.includes("vp9") ? "" : real.call(this, type); };
      });
    }
    const answer = await openAnswer(page, request, `Try this.\nMEDIA:${file(name)}`);
    // The WebKit of Playwright reports no error on a file it cannot decode; the
    // one of iOS does (read on the simulator), so here the test hands it over.
    if (name === "odd.mp4" && browserName === "webkit") await answer.locator("video").dispatchEvent("error");
    const row = answer.getByTestId("media-unplayable");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText(/non riproduce questo formato|cannot play this format/);
    await expect(answer.locator("video")).toHaveCount(0);
    const actions = row.getByRole("link");
    await expect(actions).toHaveText([/Apri|Open/, /Scarica|Download/]);
    for (const action of await actions.all()) expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(actions.nth(1)).toHaveAttribute("download", name);
    await expect(actions.nth(1)).toHaveAttribute("href", /raw=1$/);
  });
}

test("the clip of a card shows its first frame on a phone that refuses to play by itself", async ({ page, request, browserName }) => {
  await ensureBoardProject(request, PROJECT_ID);
  const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: "Delivery with a clip", status: "review" } });
  taskId = ((await res.json()) as { id: string }).id;
  const patch = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${taskId}`, { data: { previewImage: file("recording.webm"), status: "review" } });
  expect(patch.ok()).toBe(true);
  // An iPhone saving battery, word for word.
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("The request is not allowed by the user agent", "NotAllowedError"));
  });
  await resetPaneStore(request, []);
  await page.goto("/");
  await page.getByTestId("mobile-chrome-board").tap();
  const clip = page.locator('[data-testid="preview-card"] video').first();
  await clip.scrollIntoViewIfNeeded();
  await expect(clip).toHaveJSProperty("preload", "metadata", { timeout: 15_000 });
  expect(await clip.evaluate((v: HTMLVideoElement) => ({ src: v.src.endsWith("#t=0.001"), muted: v.muted, inline: v.playsInline }))).toEqual({ src: true, muted: true, inline: true });
  if (browserName === "chromium") await expect.poll(() => colorCount(clip), { timeout: 15_000 }).toBeGreaterThan(4);
});
