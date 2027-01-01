/**
 * THE EXCEPTIONS, MEASURED - so that "where possible" is a list and not an
 * adjective.
 *
 * `CHROME_BAR_SURFACES` (client/src/lib/chromeBarSurfaces.ts) says which pane
 * surfaces let their content rise behind the glass of the tab bar and which do
 * not, each with its reason. The chat, the one that does, is measured by
 * `chrome-bar-worst-case-contrast.spec.ts`. This spec measures everybody else
 * WITH THE SAME METHOD (`helpers/chrome-contrast.ts`, same 14-offset sweep, same
 * coverage mask, same worst-not-mean rule), because an exception nobody measured
 * is a claim, and the whole point of moving the inventory out of a comment was
 * to stop making claims.
 *
 * THREE ASSERTIONS PER ROW, and they check different things.
 *
 *  - The GEOMETRY is what actually makes the exception true, and it is the only
 *    one that does not depend on what the pane happens to be showing. Every cell
 *    carries the full inset (`paneCellTopInset`, `var(--chrome-bar-h)`), and
 *    only the transcript and the app's own pages take it back with a negative
 *    margin (`.chat-under-chrome`, `.under-chrome`). So for an excluded surface the check is
 *    that the inset is really there and that nothing inside the pane paints
 *    above the bottom edge of the bar. A pane with little content satisfies the
 *    second half cheaply, which is why the first half is asserted separately:
 *    the inset is the mechanism, and it holds whether the pane is full or empty.
 *
 *  - The RATIO says the labels stay legible over that surface. WCAG AA for text,
 *    the same bar the chat clears. An excluded surface has no moving backdrop,
 *    so this reading is easy by construction - and that is exactly why it is
 *    worth writing down rather than assuming: it is the number that would move
 *    the day somebody gives that pane a lighter or busier chrome strip.
 *  - The SPREAD says the exception is REAL. A row that claims
 *    `scrollsUnderChrome: false` is claiming that nothing moves under the glass
 *    while the pane is scrolled, which as a number is a backdrop spread stuck at
 *    zero across the whole sweep. If a future change lets that surface through,
 *    the spread rises and this case goes red naming the row: the table would
 *    have started describing an app that no longer exists.
 *
 * The same 0.0005 floor for every row, and ABOVE it is always red. What differs is
 * why it is still: an excluded row has nothing behind the bar, and one that scrolls
 * there is behind the full ground of the row (CHROME-UNDER-02, 1/1). The second is
 * asked first whether something went behind, or a clipped page would pass for it.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTerminalSession, deleteTerminalSession, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { AA_TESTO } from "./helpers/contrast";
import {
  BACKDROP_SPREAD_FLOOR,
  TAB_LABELS,
  expectContentBehindBar,
  setTheme,
  sweepChromeLabels,
} from "./helpers/chrome-contrast";
import { CHROME_BAR_SURFACES } from "../../client/src/lib/chromeBarSurfaces";

hermetic(test);

const bar = (page: Page) => page.locator(".pane-chrome-bar").first();
/** The cell that hosts the pane: the surface whose backdrop is under the glass. */
const cell = (page: Page) => page.locator('[data-pane-shell][data-pane-visible="1"]').first();

/**
 * How much subtree counts as "the pane is really there".
 *
 * It is a guard against the one way this spec could lie without failing: a pane
 * that mounted its shell and rendered nothing inside still has a cell, still has
 * a tab label, and still returns a perfectly quotable contrast number - about an
 * empty box. Measured while writing this: the `__files__` panel with no project
 * seeded renders ZERO descendants, and it produced readings identical to the
 * dashboard's to four decimals. The threshold has to sit far below the real
 * counts (terminal 81, dashboard 136) and far above an empty shell.
 *
 * LOWERED FROM 20 TO 10 ON 2026-09-14, and by a measurement rather than to get
 * a red to go away. The browser pane counted 49 when this floor was written and
 * counts 20 in this scene now, after `TOPIC-BROWSER-03` emptied the page area.
 * Most of that drop is not this card's: measured
 * on WebKit, the pane counted 23 before TOPIC-BROWSER-03 (8a6a3839d) and 20
 * after it, and the whole difference is the render switch's icon
 * (`button#browser-engine-toggle svg path`, 3 nodes). The other 26 had already
 * left the pane with the cards before it.
 * What decides the floor is the number that was measured, 20, not its
 * breakdown. A floor of 20 therefore stopped meaning "far below the real counts" and
 * started meaning "exactly the browser's", which fails on the pane it was meant
 * to wave through. The new floor keeps both ends: an empty shell is 0, and the
 * half-mounted terminal this same file measured at 8 nodes is still caught.
 */
const MOUNTED_NODES = 10;

/** The poll's answer when there is no shell to count at all (see `openProbePane`). */
const NO_SHELL = -1;

/**
 * THE BAR IS READ AT REST. A blank browser pane used to open its tab's address
 * dropdown by itself, over the row the sweep is about to read; it now puts the
 * caret in the new-tab page's own field (TABSHEET-01), so nothing hangs off the
 * tab. That is asserted for a browser probe rather than assumed, once the pane
 * has drawn what it shows: a surface that came back would be read as chrome.
 */
async function labelsAtRest(page: Page, probe: string): Promise<void> {
  if (probe.startsWith("browser:")) {
    // The probe has an address, and its page is a frame; a blank one has the field.
    const drawn = page.locator('[data-browser-pane] iframe, [data-testid="browser-new-tab-input"]');
    await expect(drawn.first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="tab-sheet"], [data-testid="tab-address-field"]')).toHaveCount(0);
  }

  const labels = page.locator(TAB_LABELS);
  await expect
    .poll(
      async () => {
        const total = await labels.count();
        let blank = 0;
        for (let i = 0; i < total; i++) {
          if (!((await labels.nth(i).textContent()) ?? "").trim()) blank++;
        }
        return blank;
      },
      {
        timeout: 10_000,
        message:
          "un'etichetta della barra e' senza testo: la sweep la salta, e se sono tutte cosi' non raccoglie " +
          "nessuna lettura (di solito e' l'editor dell'indirizzo rimasto aperto sopra la label)",
      },
    )
    .toBe(0);
}

/**
 * THE TERMINAL PROBE NEEDS A LIVE SESSION, and seeding one that never existed
 * is what made this file flaky on CI.
 *
 * A pane `terminal:<id>` restored from the layout is reconciled against the
 * server roster, and an id that an authoritative roster does not list - and
 * that the dormant list does not park either - is a CORPSE: the app prunes it
 * (`useTerminalLifecycle.pruneStaleTerminalPanes` + `dormantTerminalGuard`),
 * which is the behaviour that stops a dead tab from surviving every restart.
 * `terminal:inventory-probe` was exactly such an id, so the probe was seeding
 * a pane the app was right to remove.
 *
 * It was a RACE, not a constant failure, because the prune only runs over the
 * panes that are already there: the cleanup effect re-runs on the roster and on
 * the dormant answer, so if those two land BEFORE the pane store has hydrated
 * the pane is never examined and survives; if they land after, it goes. Green
 * and red were two outcomes of the same order-of-arrival, and a loaded CI shard
 * loses that race often enough to be seen twice in one night (run 34074617581,
 * shard 4: the terminal rows red at 40 s with "Welcome to Topics" in the
 * snapshot, while the server log shows the pane HAD mounted - it answered
 * `POST /api/terminal/sessions/inventory-probe/resize` with a 404 first).
 *
 * So the probe opens a REAL session and seeds ITS id. The roster then lists it,
 * nothing prunes it, and what gets measured is a terminal with a shell in it
 * rather than an empty box waiting to be buried. The name from the table
 * travels into the session, so the tab still reads `inventory-probe`.
 *
 * A plain `shell` is also the one type the idle-park pass refuses to park
 * (`RESUMABLE_TYPES`, server/lib/terminal-idle-park.ts: only the claude kinds
 * are parkable), so nothing takes it back out of the roster mid-file either.
 */
const liveTerminalSessions: string[] = [];

async function liveProbeId(request: APIRequestContext, declared: string): Promise<string> {
  if (!declared.startsWith("terminal:")) return declared;
  const session = await createTerminalSession(request, {
    cwd: "/tmp",
    name: declared.slice("terminal:".length),
  });
  liveTerminalSessions.push(session.id);
  return `terminal:${session.id}`;
}

test.afterEach(async ({ request }) => {
  const ids = liveTerminalSessions.splice(0, liveTerminalSessions.length);
  await Promise.all(ids.map((id) => deleteTerminalSession(request, id)));
});

/**
 * Open the app on the seeded probe pane, and make sure it is really THAT pane
 * that is on screen.
 *
 * The first navigation of the file can land on the welcome screen with the
 * seeded store ignored: the client writes its own snapshot back
 * (`navigator.sendBeacon` on `pagehide`, see the note in `helpers/api-fixtures.ts`)
 * and a cold first load can hydrate from the state the previous file left
 * behind. Specs that open a topic by name never notice, because the click that
 * opens it also creates the pane. Here there is nothing to click: the pane IS
 * the fixture. Measured on this file: attempt one red at 30s with "Welcome to
 * Topics" in the snapshot, retry green in 4s, twice in a row.
 *
 * So the seed is re-applied and the page reloaded until the cell appears,
 * instead of waiting longer on a page that will never show it.
 *
 * TWO ABSENCES, AND ONLY ONE OF THEM IS A REASON TO RELOAD. The SHELL of the
 * probe missing after the boot is the case above: the seed was lost. The
 * CONTENT missing inside a shell that is there is a pane still mounting - a
 * lazy body behind its suspense boundary, xterm fitting its grid - and the
 * first version of this loop reloaded on that too. That reload was the second
 * red: it unloaded a page whose store had not hydrated yet, the `pagehide`
 * flush wrote that empty store over the seed just applied, and every retry
 * booted on the welcome screen (measured on the terminal row: the shell was
 * there at 8 nodes and at 81 half a second later, and the case that ran
 * second in the file - warm caches, so the poll looked earlier - never got
 * past the 8). Now a shell that is there is waited for, and a reseed is only
 * written once the old page has LEFT, so its flush is already on the server
 * when the seed lands instead of a beat behind it.
 *
 * AND THE RETRY LOOP HAD NO BUDGET TO RETRY WITH, which is what made the red of
 * run 34035981200 permanent instead of merely slow. The number the failure
 * prints is the one thing a reader has, so the two states now print
 * differently: NO_SHELL (-1) is this loop's own reseed branch saying "nothing to
 * look at, I have re-seeded", and any value from 0 up is a real subtree count.
 * They used to share the value 0, and reading that as an empty pane sends you
 * hunting a rendering bug that is not there.
 *
 * The arithmetic is the whole story. `evaluate` on an absent shell used to wait
 * for the ACTION TIMEOUT (15 s, playwright.config.ts) before the branch could
 * even run, and the branch then pays `about:blank` + reseed + a full cold boot.
 * One attempt is therefore ~20 s of a 40 s budget: two tries, and on a loaded
 * shard the first cold load eats most of the first. The loop was not converging
 * on the race, it was timing out inside its own first attempt.
 *
 * So the probe waits FIVE seconds, not fifteen. The budget is unchanged and the
 * assertion is unchanged; what changes is that the same 40 s now buys about
 * seven attempts at the race instead of two, which is the difference between a
 * retry loop and a decorative one.
 */
/**
 * A browser probe is a PAGE: with no address the pane is a new tab, which is one
 * of the app's own pages and passes under the bar like them (CHROME-UNDER-01).
 */
async function seedProbe(request: APIRequestContext, probe: string): Promise<void> {
  if (!probe.startsWith("browser:")) return resetPaneStore(request, [probe]);
  await seedPaneStore(request, () => ({
    panes: { [probe]: { id: probe, type: "browser", title: "Inventory", titleSource: "user", url: `${E2E_BASE}/favicon.ico`, openedAt: Date.now() } },
    groups: { "group:default": { id: "group:default", paneIds: [probe], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
}

async function openProbePane(page: Page, request: APIRequestContext, probe: string): Promise<void> {
  // The probe's OWN shell, visible. Any visible shell would be satisfied by
  // the wrong pane, and then the measurement would be about that one.
  const shell = page.locator(`[data-pane-shell="${probe}"][data-pane-visible="1"]`);
  await seedProbe(request, probe);
  await goToApp(page);
  await expect
    .poll(
      async () => {
        // `evaluate` waits for the shell to attach: that wait is the boot. A
        // shell that is there answers with its subtree, small or not, and the
        // poll comes back for the rest.
        const nodes = await shell
          .evaluate((el) => el.querySelectorAll("*").length, undefined, { timeout: 5_000 })
          .catch(() => NO_SHELL);
        if (nodes !== NO_SHELL) return nodes;
        // No shell: the seed was lost. The old page goes away FIRST, so that
        // whatever it flushes on the way out lands before the seed and not on
        // top of it.
        await page.goto("about:blank");
        await seedProbe(request, probe);
        await goToApp(page);
        return NO_SHELL;
      },
      {
        timeout: 40_000,
        intervals: [500, 1000, 2000],
        message: `la pane ${probe} non ha montato il contenuto: misurare qui darebbe un numero su una scatola vuota`,
      },
    )
    .toBeGreaterThan(MOUNTED_NODES);

  // A TERMINAL IS MOUNTED WHEN IT HAS ROWS, not when it has nodes. The count
  // above is the generic guard every surface shares, and it clears well before
  // xterm has measured its cell and laid out a grid: the row container is what
  // this surface actually paints, so it is what the sweep waits for. It is a
  // condition the terminal publishes, not a delay: on a machine slow enough for
  // the grid to take a second, this waits the second instead of measuring an
  // empty rectangle.
  if (probe.startsWith("terminal:")) {
    await expect(
      shell.locator(".xterm-rows"),
      `xterm non ha disegnato le righe dentro «${probe}»: la superficie da misurare e' la griglia, non il rettangolo che la conterrà`,
    ).toBeVisible({ timeout: 15_000 });
  }

  // The sweep reads labels AT REST, which is what sits over the glass while a
  // pane is used: `labelsAtRest` puts the tab back in that state and refuses to
  // go on while a label has no ink.
  await labelsAtRest(page, probe);
}

/**
 * The rows this spec can actually open. `runtime` means the surface needs a
 * fixture built at test time (the chat, with its seeded transcript) and is
 * measured by its own spec; `null` means the row declares itself unmeasurable
 * and has to say why, which the unit test on the table enforces.
 */
const MEASURABLE = CHROME_BAR_SURFACES.filter((s) => s.probe && s.probe !== "runtime");

test.describe("L'inventario delle superfici sotto la barra di chrome", () => {
  for (const surface of MEASURABLE) {
    for (const theme of ["dark", "light"] as const) {
      test(`INVENTARIO-${surface.id}-${theme}: la riga regge AA e la sua eccezione e' vera`, async ({ page, request }) => {
        test.info().annotations.push({ type: "spec", description: "CHROME-01" });
        // Three captures per label per offset, plus a settle-poll on the strip:
        // the sweep alone is seconds, and the FIRST case of the file also pays
        // the cold load of the app (measured: 22s against 4s for the ones that
        // follow, red on attempt one and green on the retry). The budget is
        // raised rather than the wait shortened, because a shorter wait would
        // trade a slow case for a flaky one.
        test.setTimeout(60_000);

        // A page of the app starts at its top: something has to be left to
        // scroll, and the sweep goes DOWN it.
        if (surface.scrollsUnderChrome) await page.setViewportSize({ width: 1280, height: 420 });

        const probe = await liveProbeId(request, surface.probe!);
        await openProbePane(page, request, probe);
        await expect(bar(page)).toBeVisible({ timeout: 15_000 });
        await setTheme(page, theme === "dark");

        // The premise, same as the chat spec: a bar that paints its own
        // background makes every number below a measurement of that band.
        await expect(bar(page)).toHaveCSS("position", "absolute");

        const barBox = (await bar(page).boundingBox())!;
        const barBottom = barBox.y + barBox.height;

        // THE MECHANISM OF THE EXCEPTION, read off the live DOM. The inset on
        // the cell is what keeps this surface out from under the glass, and the
        // highest painted rect inside the pane is the proof that nothing found
        // a way around it (a negative margin, an absolute child, a sticky
        // header that escaped upward).
        const geometry = await cell(page).evaluate((el) => {
          const style = getComputedStyle(el);
          let highest = Number.POSITIVE_INFINITY;
          let culprit = "";
          for (const node of Array.from(el.querySelectorAll("*"))) {
            const r = node.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) continue;
            if (r.top < highest) {
              highest = r.top;
              const testId = node.getAttribute("data-testid");
              culprit = `${node.tagName.toLowerCase()}${testId ? `[${testId}]` : ""}`;
            }
          }
          return { paddingTop: parseFloat(style.paddingTop), highest, culprit };
        });

        expect(
          geometry.paddingTop,
          `la cella della superficie «${surface.id}» ha perso il rientro di \`--chrome-bar-h\`: senza quello il contenuto nasce dietro il vetro`,
        ).toBeGreaterThanOrEqual(barBox.height - 1);

        if (Number.isFinite(geometry.highest) && !surface.scrollsUnderChrome) {
          expect(
            geometry.highest,
            `qualcosa dentro la pane «${surface.id}» (${geometry.culprit}) dipinge sopra il fondo della barra: la riga la dichiara eccezione, il DOM dice il contrario`,
          ).toBeGreaterThanOrEqual(barBottom - 1);
        }

        const sweep = await sweepChromeLabels(page, {
          bar: bar(page),
          body: cell(page),
          dark: theme === "dark",
          ...(surface.scrollsUnderChrome ? { wheelStep: -40 } : {}),
        });

        // Printed whatever the verdict: the table records these numbers, and
        // whoever updates it should not have to re-run the suite to read them.
        console.log(
          `\n[MISURA ${surface.id} ${theme}] ${sweep.samples.length} letture, fondale L=${sweep.worst.backdrop.toFixed(4)}, spread ${sweep.spread.toFixed(4)}, barra ${sweep.spreadBarra.toFixed(4)}, peggiori: ${sweep.card}\n`,
        );
        test.info().annotations.push({
          type: "misura",
          description: `${surface.id} ${theme}: worst ${sweep.worst.ratio.toFixed(2)}:1, spread ${sweep.spread.toFixed(4)}`,
        });

        if (surface.scrollsUnderChrome) {
          // Under a card or beside it: the page is behind the row's full ground (CHROME-UNDER-02).
          await expectContentBehindBar(page, surface.id);
          expect(
            Math.max(sweep.spread, sweep.spreadBarra),
            `the row «${surface.id}» goes behind the bar and is read through it: its ground is missing or not full`,
          ).toBeLessThanOrEqual(BACKDROP_SPREAD_FLOOR);
        } else {
          expect(
            sweep.spread,
            `la riga «${surface.id}» e' dichiarata eccezione (\`scrollsUnderChrome: false\`) ma qualcosa scorre sotto il vetro: o la riga e' vecchia, o la pane ha smesso di rispettare il rientro della cella`,
          ).toBeLessThanOrEqual(BACKDROP_SPREAD_FLOOR);
        }

        expect(
          sweep.worst.ratio,
          `le etichette sopra la superficie «${surface.id}» devono reggere WCAG AA (${AA_TESTO}:1)`,
        ).toBeGreaterThanOrEqual(AA_TESTO);
      });
    }
  }
});
