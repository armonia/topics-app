/**
 * THE SOUND OF AN AGENT'S PAGE, from the tab to the chat's row.
 *
 * The shell is faked with an engine that keeps the mute and says who plays, as
 * `browser_audio.rs` does; that the real engine is silent is measured on a Mac
 * by `desktop-tauri/src-tauri/examples/pane_audio.rs`.
 * Screens for the design-system gate go to test-results/visual-proof.
 *
 * @covers MEDIA-07
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/browser-v2.fixture";
import { ChatPage } from "./fixtures/chat.fixture";
import { goToApp } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore, seedPaneStore, waitForTopicVisible } from "./helpers/api-fixtures";
import { beat, didascalia } from "./helpers/evidence";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const SITE = "https://example.com/tree";
interface Engine { [id: string]: { muted: boolean; playing: boolean; tried: boolean; page?: number } }
type Shell = Window & { __engine: Engine; __born: Record<string, boolean>; __tell: () => void };

async function fakeEngine(page: Page): Promise<void> {
  await fakeTauriShell(page, () => {
    const w = window as unknown as Shell;
    w.__engine = {};
    w.__born = {};
    const states = () => Object.entries(w.__engine).map(([id, s]) => ({ id, ...s }));
    // As `tell_windows` in browser_audio.rs: at each change, the whole list.
    w.__tell = () => window.dispatchEvent(new CustomEvent("topics:page-audio", { detail: states() }));
    return (cmd: string, raw?: unknown) => {
      const args = (raw ?? {}) as { id: string; url: string; muted: boolean };
      if (cmd === "browser_open") {
        const reused = !!w.__engine[args.id];
        if (!reused) {
          w.__engine[args.id] = { muted: args.muted, playing: false, tried: false };
          w.__born[args.id] = args.muted;
          w.__tell();
        }
        return { reused, url: args.url };
      }
      if (cmd === "browser_set_muted") {
        const page = w.__engine[args.id];
        if (page) Object.assign(page, { muted: args.muted, tried: args.muted && page.playing });
        w.__tell();
        return null;
      }
      if (cmd === "browser_audio_states") return states();
      if (cmd === "browser_close") { delete w.__engine[args.id]; w.__tell(); return null; }
      if (cmd === "browser_eval_js") return "";
      if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return [];
      return null;
    };
  });
}

const play = (page: Page, id: string, playing: boolean) => page.evaluate(([key, on]) => {
  const w = window as unknown as Shell;
  const sound = w.__engine[key as string]!;
  Object.assign(sound, { playing: on, tried: sound.muted && (sound.tried || on) });
  w.__tell();
}, [id, playing] as const);
const muted = (page: Page, id: string) => page.evaluate((key) => (window as unknown as Shell).__engine[key]?.muted, id);
const bornMuted = (page: Page, id: string) => page.evaluate((key) => (window as unknown as Shell).__born[key], id);

async function seedWindow(request: APIRequestContext, topicId: string, title: string): Promise<void> {
  const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topicId}`, {
    data: {
      mode: "min", minPos: { right: 24, bottom: 120 }, expandedWidth: null, activeContextId: topicId, promoted: [],
      tabs: [{ contextId: topicId, url: SITE, title, openedBy: "agent" }],
    },
    ignoreHTTPSErrors: true,
  });
  expect(res.ok()).toBe(true);
}

async function seedPersonTab(request: APIRequestContext, id: string): Promise<void> {
  await seedPaneStore(request, () => ({
    panes: { [`browser:${id}`]: { id: `browser:${id}`, type: "browser", title: "Radio", url: SITE } },
    groups: { "group:default": { id: "group:default", paneIds: [`browser:${id}`], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
}

const openChat = async (page: Page, topicId: string) => {
  await goToApp(page);
  await waitForTopicVisible(page, topicId);
  await page.locator(`[data-pane-id="${topicId}"], [data-topic-id="${topicId}"]`).first().click();
};

test.describe("the sound of an agent's page", () => {
  let topicId = "";
  test.afterEach(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
    topicId = "";
    await closeAllBrowserContexts(request);
  });

  test("born muted, heard after a click, seen and stopped from the chat's row", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
    await resetPaneStore(request, []);
    topicId = (await createTopic(request, "Galassia animata")).id;
    await seedWindow(request, topicId, "Just a simple tree");
    await fakeEngine(page);
    await openChat(page, topicId);

    const win = page.getByTestId("topic-browser-window");
    await expect(win).toHaveAttribute("data-mode", "min", { timeout: 15_000 });
    await expect.poll(() => bornMuted(page, topicId), { timeout: 20_000 }).toBe(true);
    const speaker = win.getByTestId("topic-browser-tab").getByTestId("page-sound");
    await expect(speaker).toHaveCount(0);

    await didascalia(page, "La pagina aperta dall'agente prova a suonare: è muta, e la scheda mostra l'altoparlante barrato");
    await play(page, topicId, true);
    await expect(speaker).toHaveAttribute("data-sound", "tried", { timeout: 10_000 });
    const chip = page.getByRole("treeitem", { name: "Galassia animata" }).getByTestId("topic-sound-chip");
    await expect(chip).toHaveCount(0);
    await beat(page);

    await didascalia(page, "Un clic sull'altoparlante: ora si sente, e lo dice anche la chat nella barra");
    await speaker.click();
    expect(await muted(page, topicId)).toBe(false);
    await expect(speaker).toHaveAttribute("data-sound", "on");
    await expect(chip).toBeVisible();
    await beat(page);

    await didascalia(page, "Un clic sulla chat nella barra: la pagina tace");
    await chip.click();
    expect(await muted(page, topicId)).toBe(true);
    await expect(chip).toHaveCount(0);
    await expect(speaker).toHaveAttribute("data-sound", "tried");
    await beat(page);
  });

  test("the agent's own opening is muted, and muted again on another site", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
    test.setTimeout(150_000);
    await resetPaneStore(request, []);
    topicId = (await createTopic(request, "Prove di suono")).id;
    await fakeEngine(page);
    await openChat(page, topicId);
    const open = async (url: string) => {
      const res = await request.post(`${E2E_BASE}/api/topics/${encodeURIComponent(topicId)}/browser/open-pane`, { data: { url }, ignoreHTTPSErrors: true, timeout: 60_000 });
      expect(res.ok()).toBe(true);
    };
    await open("data:text/html,<title>Uno</title>");
    await expect.poll(() => bornMuted(page, topicId), { timeout: 30_000 }).toBe(true);
    await play(page, topicId, true);
    const speaker = page.getByTestId("topic-browser-tab").getByTestId("page-sound");
    await speaker.click({ timeout: 15_000 });
    await expect(speaker).toHaveAttribute("data-sound", "on");
    await open(`${E2E_BASE}/manifest.json`);
    await expect.poll(() => muted(page, topicId), { timeout: 15_000 }).toBe(true);
  });

  test("/browser where the agent had a page: muted until the person's page is there", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
    await resetPaneStore(request, []);
    topicId = (await createTopic(request, "Galassia animata")).id;
    await seedWindow(request, topicId, "Just a simple tree");
    await fakeEngine(page);
    await openChat(page, topicId);
    await expect.poll(() => bornMuted(page, topicId), { timeout: 20_000 }).toBe(true);
    await play(page, topicId, true);

    const input = new ChatPage(page).messageInput;
    await input.fill("/browser https://example.org/mine");
    await input.press("Control+Enter");
    // Answered, and not there yet: the agent's page is still the one playing.
    await expect(input).toHaveValue("", { timeout: 10_000 });
    await beat(page, 500);
    expect(await muted(page, topicId)).toBe(true);
    // The new document is committed, as the shell numbers it.
    await page.evaluate((id) => {
      const w = window as unknown as Shell;
      Object.assign(w.__engine[id]!, { page: 1, tried: false });
      w.__tell();
    }, topicId);
    await expect.poll(() => muted(page, topicId)).toBe(false);
  });

  test("a page of the person plays as before; its speaker mutes it and moves no name", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
    await seedPersonTab(request, "person-radio");
    await fakeEngine(page);
    await goToApp(page);
    await expect.poll(() => bornMuted(page, "person-radio"), { timeout: 20_000 }).toBe(false);
    const tab = page.locator('[role="tab"][data-pane-id="browser:person-radio"]').first();
    const name = tab.getByTestId("pane-tab-label");
    await page.mouse.move(700, 600);
    const before = await name.boundingBox();
    await expect(tab.getByTestId("page-sound")).toHaveCount(0);

    await play(page, "person-radio", true);
    const speaker = tab.getByTestId("page-sound");
    await expect(speaker).toHaveAttribute("data-sound", "on", { timeout: 10_000 });
    // At rest, with the pointer elsewhere, and whole.
    await expect.poll(() => speaker.evaluate((el) => getComputedStyle(el.parentElement!).opacity)).toBe("1");
    expect(await name.boundingBox()).toEqual(before);
    await speaker.click();
    expect(await muted(page, "person-radio")).toBe(true);
    await expect(speaker).toHaveAttribute("data-sound", "tried");
  });

  for (const width of [375, 768, 1440, 3440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/visual-proof/page-sound-${name}-${width}-${colorScheme}.png` });
      const look = async (page: Page) => {
        test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
        await page.setViewportSize({ width, height: { 375: 812, 3440: 1440 }[width] ?? 900 });
        await page.emulateMedia({ colorScheme });
      };

      // A phone has no window over the chat.
      if (width >= 768) {
        test(`the minimized browser and the chat's row: ${width} ${colorScheme}`, async ({ page, request }) => {
          await look(page);
          await resetPaneStore(request, []);
          topicId = (await createTopic(request, "Galassia animata per nuova home")).id;
          await seedWindow(request, topicId, "Just a simple tree");
          await fakeEngine(page);
          await openChat(page, topicId);
          await expect(page.getByTestId("topic-browser-window")).toBeVisible({ timeout: 15_000 });
          await expect.poll(() => bornMuted(page, topicId), { timeout: 20_000 }).toBe(true);
          await page.mouse.move(width / 2, 300);
          await shot(page, "window-before");
          await play(page, topicId, true);
          const speaker = page.getByTestId("topic-browser-tab").getByTestId("page-sound");
          await expect(speaker).toHaveAttribute("data-sound", "tried", { timeout: 10_000 });
          await shot(page, "window-tried");
          await speaker.click();
          await expect(speaker).toHaveAttribute("data-sound", "on");
          await page.mouse.move(width / 2, 300);
          await shot(page, "window-on");
        });
      }

      test(`a tab of the person: ${width} ${colorScheme}`, async ({ page, request }) => {
        await look(page);
        await seedPersonTab(request, "person-radio");
        await fakeEngine(page);
        await goToApp(page);
        if (width < 768) await page.locator('[aria-label="Topics sidebar"]').getByText("Radio", { exact: true }).first().click();
        await expect.poll(() => bornMuted(page, "person-radio"), { timeout: 20_000 }).toBe(false);
        await page.mouse.move(width / 2, 500);
        await shot(page, "tab-before");
        await play(page, "person-radio", true);
        if (width >= 768) {
          const speaker = page.locator('[role="tab"][data-pane-id="browser:person-radio"]').first().getByTestId("page-sound");
          await expect(speaker).toBeVisible({ timeout: 10_000 });
          await shot(page, "tab-on");
          return;
        }
        // Where the other commands of the page are: the sheet its title opens.
        await page.getByTestId("mobile-pane-title").click({ button: "right" });
        const row = page.getByTestId("tab-sheet-sound");
        await expect(row).toBeVisible({ timeout: 10_000 });
        expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await shot(page, "tab-on");
        await row.click();
        expect(await muted(page, "person-radio")).toBe(true);
      });
    }
  }
});

/** A page with an `<audio>` that was playing when it was recorded. */
const AUDIO_PAGE = (() => {
  const wav = Buffer.alloc(44 + 16_000);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 16_000, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write("data", 36); wav.writeUInt32LE(16_000, 40); wav.fill(128, 44);
  const el = (id: number, tagName: string, childNodes: unknown[], attributes: Record<string, unknown> = {}) => ({ type: 2, id, tagName, attributes, childNodes });
  const audio = el(5, "audio", [], { id: "song", loop: "", src: `data:audio/wav;base64,${wav.toString("base64")}`, rr_mediaState: "played", rr_mediaCurrentTime: 0 });
  const at = Date.now();
  return [
    { type: 4, data: { href: "https://example.com/", width: 800, height: 600 }, timestamp: at },
    { type: 2, data: { node: { type: 0, id: 1, childNodes: [el(2, "html", [el(3, "head", []), el(4, "body", [audio])])] }, initialOffset: { top: 0, left: 0 } }, timestamp: at + 1 },
  ];
})();

test.describe("the mirror of a page of the server, as a phone or a tablet draws it", () => {
  for (const agent of [true, false]) {
    test(agent ? "an agent's page: muted before it plays, heard after a click" : "a page of the person: left as it is", async ({ page, browserProcessPageV2, request }) => {
      test.info().annotations.push({ type: "spec", description: "MEDIA-07" });
      await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 10 });
      await browserProcessPageV2.mockBrowserContexts([]);
      await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: "https://example.com", title: "Example", hasScreenshot: true });
      browserProcessPageV2.mockDomCoBrowse(AUDIO_PAGE);
      await resetPaneStore(request, []);
      const topic = await createTopic(request, "Specchio con audio");
      try {
        await page.addInitScript(([id, by]) => {
          // Once, in the app's own window: the mirror's frame shares its storage.
          if (by && window === window.top) localStorage.setItem("topics:page-audio", JSON.stringify({ [id as string]: { agent: true } }));
        }, [topic.id, agent] as const);
        await goToApp(page);
        await waitForTopicVisible(page, topic.id);
        await page.evaluate((id) => window.dispatchEvent(new CustomEvent("browser:open-and-navigate", { detail: { topicId: id, url: "https://example.com" } })), topic.id);
        const song = page.locator('[data-testid="browser-dom-cobrowse"]').first().frameLocator("iframe").locator("#song");
        await expect(song).toBeAttached({ timeout: 15_000 });
        const isMuted = () => song.evaluate((el) => (el as HTMLAudioElement).muted);
        if (!agent) {
          await beat(page, 1000);
          expect(await isMuted()).toBe(false);
          return;
        }
        await expect.poll(isMuted).toBe(true);
        const speaker = page.getByTestId("page-sound").first();
        await expect(speaker).toHaveAttribute("data-sound", "tried", { timeout: 10_000 });
        await speaker.click();
        await expect.poll(isMuted).toBe(false);
        // And muted again by the same speaker, while it plays.
        await speaker.click();
        await expect.poll(isMuted).toBe(true);
        await speaker.click();
        await expect.poll(isMuted).toBe(false);

        // The agent clicks its way to another site: the server says it is acting,
        // and the page it recorded next is somewhere else.
        browserProcessPageV2.sendAgentActive(true);
        browserProcessPageV2.sendAgentActive(false);
        const [meta, full] = AUDIO_PAGE as Array<{ data: Record<string, unknown>; timestamp: number }>;
        browserProcessPageV2.sendDomEvent({ ...meta, data: { ...meta!.data, href: "https://elsewhere.test/" }, timestamp: Date.now() });
        browserProcessPageV2.sendDomEvent({ ...full, timestamp: Date.now() });
        await expect.poll(isMuted).toBe(true);
      } finally {
        await deleteTopic(request, topic.id).catch(() => {});
      }
    });
  }
});
