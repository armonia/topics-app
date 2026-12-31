/**
 * The lists of the profile tell reading, refused and empty apart, yours and
 * another person's, and a list kept private is none of the three.
 *
 * Mutation: with a refused read of `useFollowList` kept as an empty list, the
 * first and the second test are red.
 *
 * @covers PROFILE-08
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openProfilePane } from "./helpers/profile-pane";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 120_000 });

const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
type Answer = { status: number; json: unknown };

/** The reads of one path: the first takes 4 s, and each is answered with what `next` holds then. */
async function slowFirst(page: Page, path: RegExp, next: { answer: Answer }) {
  let first = true;
  await page.route((url) => path.test(url.pathname), async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (first) {
      first = false;
      await new Promise((r) => setTimeout(r, 4_000));
    }
    await route.fulfill(next.answer).catch(() => {});
  });
}
const REFUSED: Answer = { status: 500, json: { error: "database is locked" } };

test.beforeEach(async ({ page }) => { await resetPaneStore(page.request, []); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

for (const size of SIZES) {
  test(`${size.width}: your followers are being read, then not read, then nobody`, async ({ page }) => {
    const next = { answer: REFUSED };
    await slowFirst(page, /^\/api\/people\/[^/]+\/followers$/, next);
    await page.setViewportSize(size);
    await goToApp(page);
    await openProfilePane(page);
    await page.getByTestId("profile-count-followers").click();
    const panel = page.getByTestId("profile-followers-panel");
    await expect(panel).toContainText("Lettura in corso");
    await expect(panel).not.toContainText("Nessuno ti segue ancora");
    await expect(panel.getByTestId("list-followers-failed")).toBeVisible({ timeout: 15_000 });
    await expect(panel).not.toContainText("Nessuno ti segue ancora");
    next.answer = { status: 200, json: { people: [] } };
    await panel.getByTestId("list-followers-again").click();
    await expect(panel.getByTestId("list-followers-empty")).toHaveText("Nessuno ti segue ancora.");
  });

  test(`${size.width}: another person's page is refused, read again, and tells a private list from an empty one`, async ({ page }) => {
    const person: Record<string, unknown> = {};
    await page.route((url) => url.pathname === "/api/people", async (route) => {
      const body = await (await route.fetch()).json() as { people: Array<Record<string, unknown>> };
      const me = body.people.find((p) => p.isMe)!;
      Object.assign(person, me, { id: "p2", isMe: false, displayName: "Anna Prova", counts: { followers: 2, following: 0 }, viewerFollows: false });
      await route.fulfill({ json: { ...body, people: [...body.people, person] } });
    });
    let up = false;
    await page.route((url) => url.pathname === "/api/people/p2", (route) => route.fulfill(up ? { json: person } : REFUSED));
    await page.route((url) => url.pathname === "/api/people/p2/followers", (route) => route.fulfill({ status: 403, json: { error: "followers are private" } }));
    await page.route((url) => url.pathname === "/api/people/p2/following", (route) => route.fulfill({ json: { people: [] } }));
    await page.setViewportSize(size);
    await goToApp(page);
    await openProfilePane(page);
    await page.getByTestId("profile-people-open").click();
    await page.getByTestId("person-row-p2").click();
    await expect(page.getByTestId("person-profile-error")).toContainText("Motivo: database is locked", { timeout: 15_000 });
    await expect(page.getByTestId("person-profile-missing")).toHaveCount(0);
    up = true;
    await page.getByTestId("person-profile-again").click();
    await page.getByTestId("profile-count-followers").click();
    await expect(page.getByTestId("person-list-followers-empty")).toHaveText("Questa persona non pubblica i suoi follower.");
    await page.getByTestId("profile-count-following").click();
    await expect(page.getByTestId("person-list-following-empty")).toHaveText("Nessuno, per ora.");
  });
}

test("your friends are being read, then not read, then nobody", async ({ page }) => {
  let mode: "slow" | "answer" = "slow";
  await page.route((url) => url.pathname === "/api/friendships", async (route) => {
    if (mode === "slow") {
      await new Promise((r) => setTimeout(r, 4_000));
      return route.fulfill(REFUSED).catch(() => {});
    }
    return route.fulfill({ json: { friends: [], incoming: [], outgoing: [] } });
  });
  await page.setViewportSize(SIZES[0]!);
  await goToApp(page);
  await openProfilePane(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:profile-page", { detail: { pagina: "followers", personId: null } })));
  const unread = page.getByTestId("friends-tab-unread");
  await expect(unread).toContainText("Lettura in corso");
  await expect(unread.getByTestId("friends-again")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("friends-tab-empty")).toHaveCount(0);
  mode = "answer";
  await unread.getByTestId("friends-again").click();
  await expect(page.getByTestId("friends-tab-empty")).toBeVisible();
});
