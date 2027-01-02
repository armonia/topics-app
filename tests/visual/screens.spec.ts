/**
 * THE KEY SCREENS, AS PICTURES.
 *
 * Each state is opened with fixed data and a frozen clock, checked against the
 * invariants that hold on every screen (./invariants.ts), then compared with
 * its baseline png. A deliberate change (an icon that moves) is closed by
 * declaring the screen in tests/visual/expected/<branch>.txt, without touching
 * this file and without committing a png: main rewrites them after the merge
 * (.github/workflows/visual.yml). An accidental one (8px of margin nobody asked
 * for) is red, with the diff attached to the PR.
 *
 * Runs ONLY in the pinned Playwright image (.github/workflows/visual.yml):
 * pixels from another machine are another font stack, and a baseline made on
 * a Mac would be red everywhere else.
 *
 * @covers LAYOUT-02
 * @covers MOBILE-CHROME-07
 * @covers MOBILE-CHROME-13
 * @covers SETMOB-01
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "../e2e/helpers/api-fixtures";
import { seedMessage } from "../e2e/helpers/seed-messages";
import { E2E_BASE } from "../e2e/helpers/test-server";
import { hermetic } from "../e2e/fixtures/hermetic";
import { openHomePanel, openUserMenuLevel } from "../e2e/helpers/user-menu";
import { IPHONE, SQUARE, expectSoundLayout, expectVisibleFocus, forceScreenShape, type ScreenShape } from "./invariants";

hermetic(test);

/** The day every relative date on screen is computed from. */
const NOW = new Date("2026-12-01T09:00:00+01:00");
/**
 * ONE topic. With four, rows tied on activity came out in a different order
 * on every run (measured 10/12 over five runs, whatever the spacing): a
 * picture of an order nobody fixes is a coin toss, not a baseline.
 */
const TOPICS = ["Preventivo cliente"];

let ids: string[] = [];
let chatId = "";

test.beforeAll(async ({ request }) => {
  for (const name of TOPICS) {
    ids.push((await createTopic(request, name)).id);
  }
  chatId = ids[0];
  const res = await request.get(`${E2E_BASE}/api/topics`);
  const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const keyOf = (id: string) => Object.values(topics).find((t) => t.id === id)!.sessionKey;
  const sessionKey = keyOf(chatId);
  // Fixed timestamps: the day divider otherwise shows the day of the run.
  await seedMessage(request, { sessionKey, role: "user", content: "Prepara il preventivo per il cliente di Milano", timestamp: "2026-12-01T08:50:00.000Z", sortOrder: 1 });
  await seedMessage(request, {
    sessionKey,
    role: "assistant",
    timestamp: "2026-12-01T08:51:00.000Z",
    sortOrder: 2,
    // A URL with no place to break and a code line wider than the phone: the
    // two ways a message used to widen the page (MOBILE-CHROME-13).
    content: `Fatto, il link: https://example.com/${"segment-".repeat(40)}end\n\n- analisi, 2 giorni\n- sviluppo, 8 giorni\n\n\`\`\`ts\nconst wide = "${"x".repeat(400)}";\n\`\`\``,
  });
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of ids) await deleteTopic(request, id);
  ids = [];
});

test.beforeEach(async ({ page, request }) => {
  await resetPaneStore(request, ids);
  await page.clock.setFixedTime(NOW);
});

const isPhone = () => test.info().project.name === "visual-phone";

async function settle(page: Page, shape: ScreenShape = IPHONE) {
  if (isPhone()) {
    // `coarse:` gates the finger-sized rules on (any-pointer: coarse): without
    // it this would photograph a desktop squeezed into a phone.
    expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches), "a finger").toBe(true);
    await forceScreenShape(page, shape);
  }
  // No settle wait of our own: toHaveScreenshot waits for two identical frames.
  await page.evaluate(() => document.fonts.ready);
}

/**
 * The picture starts only when the page is still. toHaveScreenshot stops CSS
 * animations, but not what moves through JS (a sheet pushed by a spring or rAF):
 * Still = no running animation and every box in the same place for 2 frames.
 * One driven by the scroll (MENU-05) always reads "running" but moves only with
 * the scroll: it is not waited for.
 */
async function waitStill(page: Page) {
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __still?: { sig: string; frames: number } };
      const running = document.getAnimations().some((a) => a.playState === "running" && a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Infinity);
      const sig = Array.from(document.querySelectorAll("body *"), (el) => {
        const r = el.getBoundingClientRect();
        return `${r.x | 0},${r.y | 0},${r.width | 0},${r.height | 0}`;
      }).join(";");
      const prev = w.__still;
      w.__still = { sig, frames: !running && prev?.sig === sig ? prev.frames + 1 : 0 };
      return w.__still.frames >= 2;
    },
    undefined,
    { polling: "raf", timeout: 10_000 },
  );
  await page.evaluate(() => delete (window as unknown as { __still?: unknown }).__still);
}

async function shoot(page: Page, view: string, shape: ScreenShape = IPHONE) {
  // A screen still loading is not the screen: no skeleton, no «Carico…» (the
  // profile baseline was once a skeleton, and its next run was red for it).
  await expect(page.locator('[data-testid*="skeleton"]')).toHaveCount(0);
  // The machine's load on the phone's profile starts with the same word, and is not a wait.
  await expect(page.getByText(/^Carico\b(?! del Mac\b)/)).toHaveCount(0);
  // Where the chat pane is on screen (the desktop home restores it), its rows,
  // not its skeleton: a skeleton mounted after the check above became a baseline.
  if (await page.getByTestId("chat-input-area").first().isVisible()) {
    await expect(page.getByText("Prepara il preventivo").first()).toBeVisible();
  }

  // The caret is hidden but the focus ring is not: whether the composer holds focus
  // depends on timing, so the picture has no focus and the ring is asserted apart,
  // AFTER the picture: focusing a field can open its popover (the board's filters).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // The app is a fixed shell: the document never scrolls. Focusing a field in a
  // sheet can scroll it anyway, and that offset outlives the blur: the fixed sheets
  // stay, the page under them slides up under the notch (a settings-nodes baseline
  // once had «Profilo» at y=0 instead of below the 62 px notch).
  await page.evaluate(() => window.scrollTo(0, 0));
  await waitStill(page);
  // The phone and the desktop share view names: the KNOWN key carries the project.
  await expectSoundLayout(page, isPhone() ? view : `desktop ${view}`, { touch: isPhone(), shape: isPhone() ? shape : undefined });
  // The live memory reading of the machine is the one number no fixture fixes.
  // What no fixture fixes: the machine's live memory, CPU and load figures of the user bar (and
  // the frame rate the browser draws at, with its curve), the connection dot that follows the
  // socket, this install's random id, the machine's own line (the container's name, its free GB,
  // or that it has not reported yet: whichever came first).
  // The user bar is masked whole: its figures are as wide as their digits and push the name beside
  // them, so a mask on each one moved with the number (365 px, green and red in the same job).
  await expect(page).toHaveScreenshot(`${view}.png`, {
    maxDiffPixels: TOLERANCE[isPhone() ? view : `desktop ${view}`] ?? 0,
    mask: [page.locator('[role="treeitem"] span[aria-hidden="true"].block.h-3'), page.getByTestId("identity-me-profile"), page.getByTestId("figure-memory"), page.getByTestId("figure-cpu"), page.getByTestId("figure-fps"), page.getByText(/\d+ MB/), page.getByText(/^\d+%$/), page.getByTestId("connection-status"), page.getByText(/^[0-9a-f]{16,}$/), page.getByTestId("worktrees-machine-line")],
  });
  await expectVisibleFocus(page, isPhone() ? view : `desktop ${view}`);
}

/**
 * Pixels a picture may differ by, per file. Zero unless a file has shown a
 * measured, harmless flutter; each entry says what flutters and how much.
 */
const TOLERANCE: Record<string, number> = {
  // The presence badge on the Profile door: 3 px measured, inside its 17x17 box.
  "home-square": 10,
  // The Hetzner Cloud / Token API row sits on a sub-pixel boundary and flips by 1 px between runs (~570 px measured).
  "settings-nodes": 800,
};

/** The phone opens its screens from the bottom bar; the desktop from the address. */
const PHONE_DOORS = [
  ["board", "mobile-chrome-board"],
  ["waiting", "mobile-chrome-waiting"],
  ["search", "mobile-chrome-search"],
  ["profile", "mobile-chrome-profile"],
] as const;

test("home", async ({ page }) => {
  await page.goto(E2E_BASE);
  await expect(page.getByText(TOPICS[0]).first()).toBeVisible();
  await settle(page);
  await shoot(page, "home");
});

/**
 * The same home on a square screen with no notch: the sidebar's first row sits
 * right under a title row that starts at 0, and the bottom bar is a straight
 * row with square corners (MOBILE-CHROME-03), same code as the round iPhone.
 */
test("MOBILE-CHROME-03 home on a square screen", async ({ page }) => {
  test.skip(!isPhone(), "the screen shape is the phone's");
  await page.goto(E2E_BASE);
  await expect(page.getByText(TOPICS[0]).first()).toBeVisible();
  await settle(page, SQUARE);
  await shoot(page, "home-square", SQUARE);
});

test("chat", async ({ page }) => {
  await page.goto(`${E2E_BASE}/tab/chat/${chatId}`);
  // On the phone too the address opens the chat itself, not the list in front of it.
  await expect(page.getByTestId("chat-input-area").first()).toBeVisible();
  await expect(page.getByText("Prepara il preventivo")).toBeVisible();
  await settle(page);
  await shoot(page, "chat");
});

test("settings", async ({ page }) => {
  test.skip(!isPhone(), "the Topics menu is the phone's door to the settings");
  await page.goto(E2E_BASE);
  await expect(page.getByText(TOPICS[0]).first()).toBeVisible();
  await page.getByTestId("mobile-chrome-profile").click();
  await page.getByTestId("profile-home-tools").getByTestId("sidebar-topics-menu").click();
  await expect(page.getByTestId("sidebar-topics-menu-panel")).toBeVisible();
  await settle(page);
  await shoot(page, "settings");
});

/** Every settings form; on the phone each one is a sheet (SETMOB-01). */
const FORMS = ["plan", "nodes", "providers", "tools", "calendar"] as const;
const FORM_ID = { plan: "topics-menu-plan", nodes: "devices-machines", providers: "", tools: "home-panel-tools", calendar: "home-panel-calendar" };

for (const form of FORMS) {
  test(`phone settings ${form}`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
    test.skip(!isPhone(), "the sheets are the phone's form");
    await page.goto(E2E_BASE);
    await settle(page);
    const sheet = form === "plan" || form === "nodes" ? await openUserMenuLevel(page, form) : await openHomePanel(page, form);
    // Each form is a chunk of its own: photograph the form, not its placeholder.
    await expect(form === "providers" ? page.getByTestId("providers-level") : sheet.getByTestId(`${FORM_ID[form]}-form`)).toBeVisible();
    // The two menu levels fill their form after a fetch: wait for its field.
    if (form === "plan" || form === "nodes") await expect(sheet.getByRole("textbox").first()).toBeVisible();
    // The sheet sizes itself to its content as it lands: wait until its top
    // edge reads the same twice, 250 ms apart (the body never settles: the
    // sidebar keeps ticking, so the generic settle helper times out here).
    // Six equal reads in a row (1.5 s): the providers sheet lands in two steps
    // (root, then its level with a back arrow), each still for a moment.
    let last = NaN;
    let still = 0;
    await expect.poll(async () => {
      const top = await sheet.evaluate((e) => Math.round(e.getBoundingClientRect().top));
      still = top === last ? still + 1 : 0;
      last = top;
      return still >= 6;
    }, { intervals: [250], timeout: 15_000 }).toBe(true);
    await settle(page);
    await shoot(page, `settings-${form}`);
  });
}

for (const [view, door] of PHONE_DOORS) {
  test(`phone ${view}`, async ({ page }) => {
    test.skip(!isPhone(), "the bottom bar exists only on the phone");
    await page.goto(E2E_BASE);
    await settle(page);
    await page.getByTestId(door).tap();
    await settle(page);
    await shoot(page, view);
  });
}
