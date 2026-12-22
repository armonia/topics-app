/**
 * A PICTURE IS SEEN WHEN THE PAGE'S ORIGIN IS NOT THE SERVER'S.
 *
 * In the desktop shell the page lives on `tauri://localhost`, where no route
 * answers, and the data comes from the loopback proxy. An `<img>` with a
 * relative `/media/…` was therefore a broken icon, in the chat and in the
 * board's comments, while the same file answered 200 on the proxy. The picture
 * an `open_browser_pane` leaves in the message was lost for another reason:
 * the schema of the stored detail did not know its `media` key and dropped it.
 *
 * Here the page's own origin refuses the media routes, as `tauri://` does, and
 * the proxy address is answered from the TEST server.
 *
 * @covers CHAT-MEDIA-01
 * @covers SHOWN-01
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell, SHELL_PROXY_HOST } from "./helpers/fake-tauri-shell";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";

hermetic(test);

const FOLDER = "other-origin";
const MEDIA_DIR = join(E2E_DATA_DIR, ".app-data", "media", FOLDER);
const PROJECT_ID = "images-other-origin";
const file = (name: string) => join(MEDIA_DIR, name);

async function pageOffTheServer(page: Page): Promise<void> {
  await fakeTauriShell(page, () => (cmd: string) => (cmd === "person_key_status" ? { state: "ok", remedy: null, managed: false } : null));
  const media = (url: URL) => /^\/(media|api\/media|uploads)(\/|$)/.test(url.pathname);
  await page.route((url) => url.host !== SHELL_PROXY_HOST && media(url), (route) => route.abort());
  await page.route((url) => url.host === SHELL_PROXY_HOST && media(url), async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({ response: await page.request.get(`${E2E_BASE}${url.pathname}${url.search}`, { ignoreHTTPSErrors: true }) });
  });
}

const expectPainted = async (image: Locator) => {
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
};

test.beforeAll(() => {
  mkdirSync(MEDIA_DIR, { recursive: true });
  for (const name of ["written.png", "served.png", "opened.png", "comment.png"]) copyFileSync(join("public", "icons", "icon-192.png"), file(name));
});

for (const width of [1440, 375]) {
  test(`chat: written images and the opened one are painted at ${width}px`, async ({ page, request }) => {
    const name = `images-origin-${width}-${Date.now()}`;
    const topicId = (await createTopic(request, name)).id;
    try {
      await resetPaneStore(request, [topicId]);
      const row = await request.post(`${E2E_BASE}/api/test/topics/${topicId}/session-row`, {
        ignoreHTTPSErrors: true,
        data: {
          role: "assistant",
          content: "Ecco le foto",
          blocks: [
            {
              kind: "tool",
              toolCall: {
                id: "o1",
                name: "open_browser_pane",
                args: { url: file("opened.png") },
                status: "success",
                // As the server stores it: the detail is already derived, `media` beside the result.
                detail: { type: "browser", url: file("opened.png"), contextId: "ctx-origin", visible: false, media: file("opened.png"), result: "Browser context ready" },
              },
            },
            { kind: "text", text: `Ecco le foto\n\n![Scritta](/media/${FOLDER}/written.png)\n\n![Servita](/api/media?path=${encodeURIComponent(file("served.png"))})` },
          ],
        },
      });
      expect(row.ok()).toBe(true);
      await page.setViewportSize({ width, height: 900 });
      await pageOffTheServer(page);
      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(name));
      const message = page.getByTestId("message-content-assistant").first();
      await expect(message).toBeVisible({ timeout: 15_000 });
      try {
        await expectPainted(message.getByRole("img", { name: "Scritta" }).or(message.getByRole("button", { name: "Scritta" })));
        await expectPainted(message.getByRole("img", { name: "Servita" }).or(message.getByRole("button", { name: "Servita" })));
        await expectPainted(message.getByTestId("browser-open-marker-media").getByTestId("media-image"));
      } finally {
        await page.screenshot({ path: `test-results/visual-proof/chat-images-other-origin-${width}.png` });
      }
      // Enlarged, it reads the same address.
      await message.getByRole("button", { name: "Scritta" }).click();
      await expectPainted(page.getByTestId("image-lightbox").locator("img"));
    } finally {
      await deleteTopic(request, topicId).catch(() => {});
    }
  });
}

test("board: an image written in a comment is painted", async ({ page, request }) => {
  const task = await (await request.post(`/api/boards/${PROJECT_ID}/tasks`, { data: { text: "Card with a picture", status: "review" } })).json();
  try {
    const posted = await request.post(`/api/boards/${PROJECT_ID}/tasks/${task.id}/comments`, {
      data: { content: `Pronta\n\n![Anteprima](/media/${FOLDER}/comment.png)`, quiet: true },
    });
    expect(posted.ok()).toBe(true);
    await pageOffTheServer(page);
    await page.goto(`/task/${task.id}`);
    const drawer = page.getByTestId("task-detail-drawer");
    await expectPainted(drawer.getByAltText("Anteprima").first());
  } finally {
    await deleteTask(request, PROJECT_ID, task.id);
  }
});
