/**
 * CLOSING ONE BROWSER TAB SILENCES THAT TAB. A TAB THAT IS ONLY HIDDEN PLAYS ON.
 *
 * Card 14c58dfd: "chiudendo una scheda del browser la musica continua a
 * suonare". The fix for the topic window's X (CHAT-BROWSER-04) did not cover
 * the X of a single tab, and nothing proved it: the unit tests fake the shell
 * (`useTauriBrowser.silence.test.ts`) or the document (`paneMedia.test.ts`).
 *
 * HERE THE AUDIO IS REAL. Playwright runs the web build in Chromium, so the
 * native view is faked (`helpers/fake-tauri-shell.ts`), but each "view" the
 * fake shell opens is a REAL document: a same-origin iframe placed at the
 * bounds the pane asks for, with an `<audio>` that plays a generated tone. The
 * person presses play inside the page, and `browser_eval_js` runs the app's
 * scripts in that document, as the shell runs them in the WKWebView.
 *
 * WHY THE FAKE'S `browser_close` KEEPS THE DOCUMENT. Removing the iframe would
 * silence it by itself and the test could not fail. In the shell the close is
 * not the instant the page stops: the hook waits a 350 ms grace (or a move's
 * timeout), WebKit tears the view down asynchronously, and a view that refuses
 * to close stays alive with its label burned (`close_verdict` in
 * browser_panes.rs). So the fake hides the closed page and lets it live, which
 * is the worst case of the real shell: whatever still sounds after the X is
 * what the client failed to stop. Before the fix this spec is red on exactly
 * that: the closed tab's audio is still playing.
 *
 * @covers CHAT-BROWSER-04
 */
import { expect, test, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, waitForTopicVisible } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
// The clip is the proof the card asks for: the tab plays, the X, silence.
test.use({ video: VIDEO_ON });

const MUSIC = "music-tab";
const QUIET = "quiet-tab";

/**
 * A shell whose views are real documents.
 *
 * Runs in the page before the app (see `fakeTauriShell`): only page globals.
 * `window.__views[id]` is the iframe of each view ever opened, closed or not.
 */
async function fakeShellWithRealPages(page: Page): Promise<void> {
  await fakeTauriShell(page, () => {
    const w = window as unknown as {
      __calls: Array<{ cmd: string; id?: string }>;
      __views: Record<string, HTMLIFrameElement>;
      __tone?: string;
    };
    w.__calls = [];
    w.__views = {};

    /** Thirty seconds of a 440 Hz tone as a WAV blob: real audio, no network, and a clock that never wraps inside the test. */
    const tone = (): string => {
      if (w.__tone) return w.__tone;
      const rate = 8000, seconds = 30, n = rate * seconds;
      const buf = new ArrayBuffer(44 + n * 2);
      const v = new DataView(buf);
      const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      str(36, "data"); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), true);
      w.__tone = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
      return w.__tone;
    };

    const pageFor = (url: string): string => {
      const music = url.includes("music");
      const body = music
        ? `<h1>&#9835; Track</h1><audio id="track" loop controls src="${tone()}"></audio>
           <p><button id="play" style="font-size:20px;padding:8px 20px">Play</button></p>
           <p id="state" style="font:16px monospace">paused</p>
           <script>
             var a = document.getElementById('track'), s = document.getElementById('state');
             document.getElementById('play').onclick = function () { a.play(); };
             window.__ticks = 0;
             setInterval(function () { window.__ticks++; s.textContent = (a.paused ? 'paused' : 'PLAYING') + ' t=' + a.currentTime.toFixed(1) + 's'; }, 100);
           </script>`
        : `<h1>Quiet page</h1><p>Nothing plays here.</p>`;
      return `<!doctype html><html><body style="font-family:sans-serif;background:#fff;margin:16px">${body}</body></html>`;
    };

    const viewOf = (id: string | undefined) => (id ? w.__views[id] : undefined);

    // For the clip only: what every page the shell ever opened is doing, drawn
    // in a corner of the window, so the silence after the X can be SEEN. A
    // closed page is hidden, its line stays.
    const monitor = () => {
      let el = document.getElementById("e2e-audio-monitor");
      if (!el) {
        if (!document.body) return;
        el = document.createElement("div");
        el.id = "e2e-audio-monitor";
        el.style.cssText = "position:fixed;left:8px;bottom:40px;z-index:2147483600;background:#111;color:#fff;font:13px/1.5 monospace;padding:6px 10px;border-radius:6px;pointer-events:none;white-space:pre";
        document.body.appendChild(el);
      }
      el.textContent = "audio (fake shell)\n" + Object.entries(w.__views).map(([id, f]) => {
        const m = Array.from(f.contentDocument?.querySelectorAll("audio,video") ?? []) as HTMLMediaElement[];
        const sound = m.some((x) => !x.paused && !x.ended);
        const t = m.reduce((acc, x) => acc + x.currentTime, 0);
        return `${id.padEnd(11)} ${f.dataset.closed === "1" ? "CLOSED" : "open  "} ${m.length ? (sound ? "PLAYING" : "silent ") + " t=" + t.toFixed(1) + "s" : "no media"}`;
      }).join("\n");
    };
    setInterval(monitor, 100);

    return (cmd: string, args?: unknown) => {
      const a = (args ?? {}) as { id?: string; url?: string; js?: string; visible?: boolean; x?: number; y?: number; width?: number; height?: number };
      w.__calls.push({ cmd, id: a.id });
      const view = viewOf(a.id);
      switch (cmd) {
        case "browser_open": {
          if (view && view.dataset.closed !== "1") return Promise.resolve(null);
          const f = document.createElement("iframe");
          f.dataset.view = String(a.id);
          f.style.cssText = "position:fixed;border:0;z-index:2147483000;background:#fff;left:-100000px;top:0;width:800px;height:600px";
          f.srcdoc = pageFor(String(a.url ?? ""));
          document.body.appendChild(f);
          w.__views[String(a.id)] = f;
          return new Promise((resolve) => f.addEventListener("load", () => resolve(null), { once: true }));
        }
        case "browser_set_bounds":
          if (view) Object.assign(view.style, { left: `${a.x}px`, top: `${a.y}px`, width: `${a.width}px`, height: `${a.height}px` });
          return Promise.resolve(null);
        case "browser_set_visible":
          if (view) view.style.visibility = a.visible ? "visible" : "hidden";
          return Promise.resolve(null);
        case "browser_eval_js": {
          // The shell answers a string, '' when the script throws.
          try {
            const r = (view?.contentWindow as unknown as { eval?: (s: string) => unknown } | null)?.eval?.(String(a.js ?? ""));
            return Promise.resolve(r == null ? "" : typeof r === "string" ? r : JSON.stringify(r));
          } catch {
            return Promise.resolve("");
          }
        }
        case "browser_close":
          // Hidden, NOT destroyed: see the header. The document lives on.
          if (view) { view.dataset.closed = "1"; view.style.visibility = "hidden"; }
          return Promise.resolve(null);
        case "browser_devtools_open":
          return Promise.resolve(false);
        case "browser_download_progress":
          return Promise.resolve([]);
        default:
          if (cmd.startsWith("browser_take_")) return Promise.resolve([]);
          return Promise.resolve(null);
      }
    };
  });
}

/** What a view's document is doing: is anything playing, and where its clock is. */
const mediaOf = (page: Page, id: string) =>
  page.evaluate((id) => {
    const f = (window as unknown as { __views: Record<string, HTMLIFrameElement> }).__views[id];
    const d = f?.contentDocument;
    if (!d) return { exists: false, closed: false, playing: 0, time: 0 };
    const media = Array.from(d.querySelectorAll("audio,video")) as HTMLMediaElement[];
    return {
      exists: true,
      closed: f.dataset.closed === "1",
      playing: media.filter((m) => !m.paused && !m.ended).length,
      time: media.reduce((t, m) => t + m.currentTime, 0),
    };
  }, id);

/** Every media element in every view the shell ever opened that is still playing. */
const playingAnywhere = (page: Page) =>
  page.evaluate(() => {
    const views = (window as unknown as { __views: Record<string, HTMLIFrameElement> }).__views;
    return Object.entries(views).flatMap(([id, f]) =>
      Array.from(f.contentDocument?.querySelectorAll("audio,video") ?? [])
        .filter((m) => !(m as HTMLMediaElement).paused && !(m as HTMLMediaElement).ended)
        .map(() => id));
  });

/**
 * The audio really advances: its clock moves by a full second. A second and
 * not less, so the clip shows each state long enough to be read.
 */
async function expectSounding(page: Page, id: string, why: string): Promise<void> {
  const before = (await mediaOf(page, id)).time;
  await expect.poll(async () => (await mediaOf(page, id)).time - before, { message: why, timeout: 8_000 }).toBeGreaterThanOrEqual(1);
  expect((await mediaOf(page, id)).playing, why).toBeGreaterThan(0);
}

/** How many times the page's own 100 ms timer has run: the closed document is alive and its time passes. */
const ticksOf = (page: Page, id: string) =>
  page.evaluate((id) => {
    const f = (window as unknown as { __views: Record<string, HTMLIFrameElement> }).__views[id];
    return ((f?.contentWindow as unknown as { __ticks?: number } | null)?.__ticks) ?? 0;
  }, id);

/** The page lives on for ten of its own ticks and its audio clock does not move by a hair. */
async function expectStill(page: Page, id: string, why: string): Promise<void> {
  const t0 = (await mediaOf(page, id)).time;
  const k0 = await ticksOf(page, id);
  await expect.poll(() => ticksOf(page, id), { message: "the closed page stopped ticking: nothing left to hear or to check", timeout: 5_000 }).toBeGreaterThanOrEqual(k0 + 10);
  expect((await mediaOf(page, id)).time, why).toBe(t0);
}

test.describe("closing a browser tab silences it", () => {
  test.describe.configure({ timeout: 90_000 });

  test("the X of a playing tab stops its audio; a tab only hidden by another plays on", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-BROWSER-04" });
    await resetPaneStore(request, []);
    const topic = await createTopic(request, `E2E-Tab-Silence-${Date.now()}`);
    try {
      const seeded = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topic.id}`, {
        data: {
          mode: "exp", minPos: null, expandedWidth: 560, promoted: [], activeContextId: MUSIC,
          tabs: [
            { contextId: MUSIC, url: "https://music.test/track", title: "Track", openedBy: "user" },
            { contextId: QUIET, url: "https://quiet.test/", title: "Quiet", openedBy: "user" },
          ],
        },
        ignoreHTTPSErrors: true,
      });
      expect(seeded.ok()).toBeTruthy();
      await fakeShellWithRealPages(page);
      await goToApp(page);
      await waitForTopicVisible(page, topic.id);
      await page.locator(`[data-pane-id="${topic.id}"], [data-topic-id="${topic.id}"]`).first().click();
      const win = page.locator('[data-testid="topic-browser-window"]:not([data-parked])');
      await expect(win).toBeVisible({ timeout: 15_000 });
      const tab = (ctx: string) => win.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctx}"]`);
      await expect.poll(async () => (await mediaOf(page, MUSIC)).exists, { timeout: 30_000 }).toBe(true);

      // The person presses play inside the page: a real gesture, real audio.
      const music = page.frameLocator(`iframe[data-view="${MUSIC}"]`);
      await expect(page.locator(`iframe[data-view="${MUSIC}"]`)).toBeInViewport({ timeout: 15_000 });
      await music.locator("#play").click();
      await expectSounding(page, MUSIC, "the track never started: the spec proves nothing");

      // Another tab in front: the music tab is hidden, not closed. It plays on.
      await tab(QUIET).click();
      await expect.poll(async () => (await mediaOf(page, QUIET)).exists, { timeout: 30_000 }).toBe(true);
      await expectSounding(page, MUSIC, "a tab only hidden by another one went quiet (CHAT-BROWSER-04)");

      // Back to it, and its X.
      await tab(MUSIC).click();
      await expect(tab(MUSIC)).toHaveAttribute("data-active", "true");
      await expectSounding(page, MUSIC, "the track stopped before the X");
      await tab(MUSIC).getByTestId("topic-browser-tab-close").click();
      await expect(tab(MUSIC)).toHaveCount(0);

      // The shell was asked to close it, and nothing plays anywhere any more.
      await expect.poll(async () => (await mediaOf(page, MUSIC)).closed, { timeout: 5_000 }).toBe(true);
      await expect.poll(() => playingAnywhere(page), {
        message: "the closed tab is still playing",
        timeout: 3_000,
      }).toEqual([]);
      await expectStill(page, MUSIC, "the closed tab's audio clock kept running");

      // The next track of a playlist, an autoplay: whatever starts in the closed page is stopped too.
      await page.evaluate((id) => {
        const f = (window as unknown as { __views: Record<string, HTMLIFrameElement> }).__views[id];
        void (f.contentDocument?.getElementById("track") as HTMLAudioElement | null)?.play().catch(() => {});
      }, MUSIC);
      await expect.poll(() => playingAnywhere(page), {
        message: "a track that started after the close plays from a tab nobody can see",
        timeout: 3_000,
      }).toEqual([]);

      await expectStill(page, MUSIC, "the track that started after the close went on");

      // The tab that stays is untouched: it is still on screen and was never closed.
      await expect(tab(QUIET)).toBeVisible();
      expect((await mediaOf(page, QUIET)).closed).toBe(false);
    } finally {
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });
});
