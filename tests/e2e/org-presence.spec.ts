/**
 * Organisation presence, SEEN.
 *
 * The original work (05455772) had six tests on the pure function and one
 * integration test on the route, and it passed all of them. None of the seven
 * looked at the screen: the function could count, the route could answer, and
 * had the number never reached anybody's eyes they would have stayed green all
 * the same. That is the commonest way a feature comes out "done" and is not
 * there.
 *
 * Here we look at the pixel: the people are listed, the right ones are marked
 * as here, and nothing is said when there is nobody.
 *
 * WHERE THE PIXEL IS NOW. The band at the foot of the column is two things, the
 * friends who are here and ONE card (STATUSLINE-04). Friends and groups are not
 * rows of the menu that card opens: the menu's account row opens the profile,
 * the profile opens the friends panel and the organisation page, and a dot
 * marks who is online. A request waiting is said on the account row itself.
 *
 * @covers STATUSLINE-01, STATUSLINE-04
 */
import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { openSystemPart } from "./helpers/open-perf-panel";
import { pressUserCard } from "./helpers/user-card";

// The border between this file and the previous one: without it, this spec
// inherits whatever the tests before it left in the shared DB.
hermetic(test);

const SHOTS = "test-results/presence";

/** A member as the route sends it: raw milliseconds, not a boolean. */
function membro(id: string, name: string, lastSeenAt: number | null) {
  return { id, name, email: `${id}@example.test`, role: "member", lastSeenAt };
}

/**
 * The minimum identity data needed for the card to be drawn at all.
 *
 * `/api/auth/session` has to say `paired`: the whole band sits behind
 * `session.status !== 'paired'`, which returns null, so on an installation with
 * no pairing there is no presence regardless of the members.
 */
async function stubIdentity(
  page: Page,
  membri: ReturnType<typeof membro>[],
  ioId = "io",
  rubrica: Array<{ id: string; displayName: string; isMe: boolean }> = [{ id: "io", displayName: "Io", isMe: true }],
  amici: Array<{ id: string; displayName: string; lastSeenAt: number | null }> = [],
) {
  // The shape is the REAL one of the route (`refreshSession` in
  // lib/auth/session.ts): `paired` plus `as` plus `name`, not an already chewed
  // `status`. An invented stub would have left the card unmounted and the red
  // would have blamed the presence instead of the fake server.
  await page.route("**/api/auth/session", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ paired: true, as: "loopback", name: "Questo computer",
                             role: "owner", personId: ioId }) }));
  await page.route("**/api/auth/devices", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ devices: [{ connected: true, revokedAt: null }] }) }));
  // The organisation page opens on the group `me` names.
  await page.route("**/api/auth/me", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ person: { id: ioId, name: "Io", email: null },
                             org: { id: "org1", name: "Acme Group", logo_url: null, members: membri.length } }) }));
  await page.route("**/api/auth/orgs", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ orgs: [{ id: "org1", name: "Acme Group", installation: true }] }) }));
  // The address book: this is where the client learns who you are
  // (`useIdentityPresence`), not the session. They are two different fetches,
  // and that is exactly why `presentiOra` has to keep quiet while the identity
  // is not there yet.
  // The WHOLE shape of a person, `stats` and the follow fields included. A half
  // stub is not a smaller stub, it is a different server: the followers page
  // reads the counters, and a person without them took the pane down to its
  // error screen while the test was blaming the deep link.
  await page.route(/\/api\/people(\?[^/]*)?$/, (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({
        people: rubrica.map((p) => ({
          email: null,
          githubLogin: null,
          github: null,
          stats: { prompts: 0, inputTokens: 0, outputTokens: 0, costCents: 0, ultimoPrompt: null },
          counts: { followers: 0, following: 0 },
          viewerFollows: false,
          followsViewer: false,
          lastSeenAt: null,
          ...p,
          ...(p.isMe ? { id: ioId } : {}),
        })),
      }) }));
  // The followers page asks for the two lists of whoever is `isMe`. Unrouted
  // they would reach the real server, which in this stubbed world knows none of
  // these ids and answers 404: the page would then draw an empty state that has
  // nothing to do with what the test is looking at.
  await page.route("**/api/people/*/follow*", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ people: [] }) }));
  await page.route("**/api/auth/orgs/*/members", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({ members: membri }) }));
  // THE CHIPS READ THE GRAPH, not these members. The friends used to be
  // computed from the organisation address book, which is why they were
  // labelled "People": the two are stubbed apart here because they are two
  // different questions, and a test that fed one from the other could no
  // longer tell them apart.
  await page.route("**/api/friendships", (r) =>
    r.fulfill({ status: 200, contentType: "application/json",
      body: JSON.stringify({
        friends: amici.map((p) => ({
          email: null,
          githubLogin: null,
          github: null,
          stats: null,
          isMe: false,
          counts: null,
          viewerFollows: false,
          followsViewer: false,
          since: 0,
          ...p,
        })),
        incoming: [],
        outgoing: [],
      }) }));
}

/** Open the one door of the chrome and hand back the menu. */
async function openMenu(page: Page) {
  const card = page.getByTestId("identity-me-profile");
  await expect(card).toBeVisible({ timeout: 20000 });
  await pressUserCard(card);
  const menu = page.getByTestId("profile-menu");
  await expect(menu).toBeVisible({ timeout: 10000 });
  return menu;
}

/** From the menu to your Profile: your row, then the button of your card. */
async function openProfile(page: Page) {
  const menu = await openMenu(page);
  await menu.getByTestId("account-identity").click();
  await page.getByTestId("settings-profile-edit").click();
}

/** From the menu to the organisation page. */
async function openOrgs(page: Page) {
  await openProfile(page);
  await page.getByTestId("profile-organizations-open").click();
  const org = page.getByTestId("settings-page-organization");
  await expect(org).toBeVisible({ timeout: 20000 });
  return org;
}

/** From the menu to the friends panel of the profile. */
async function openFriends(page: Page) {
  await openProfile(page);
  await page.getByTestId("profile-friends-open").click();
  const panel = page.getByTestId("profile-friends-panel");
  await expect(panel).toBeVisible({ timeout: 20000 });
  return panel;
}

/** One per member listed on the organisation page, and one per member marked online. */
const MEMBERS = '[data-testid^="org-member-profile-"]';
const ONLINE = '[data-testid^="org-member-online-"]';

/**
 * A SHOT OF THE MENU AND OF THE CARD THAT OPENED IT, and nothing else.
 *
 * A full-page screenshot of a panel 288px wide is 95% of a window nobody is
 * looking at, and at card size it becomes an unreadable grey rectangle. The
 * clip takes the panel plus a margin, and stays wider than it is tall so the
 * board crops nothing off the bottom.
 */
async function clipShot(page: Page, panel: ReturnType<Page["getByTestId"]>, path: string) {
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  const vh = page.viewportSize()?.height ?? 800;
  // THE PANEL IS ON SCREEN. It flips above the card by itself and caps its own
  // height; a panel past either edge is a wrong panel, and the shot would be
  // a picture of the wrong panel.
  expect(box!.y, `the menu starts at ${box!.y}`).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height, `the menu ends at ${box!.y + box!.height} in a ${vh}px window`).toBeLessThanOrEqual(vh);
  const width = Math.min(760, Math.max(660, Math.round(box!.x + box!.width + 40)));
  // Landscape when the panel allows it (a card crops the excess off the
  // BOTTOM), and as tall as the panel when it does not: the menu holds the
  // account, the people and the commands, and cropping the actions off the
  // foot of it would cut exactly the part the shot is for.
  const height = Math.min(vh, Math.max(Math.round(width * 0.66), Math.round(box!.height + 40)));
  const y = Math.max(0, Math.round(box!.y + box!.height + 20 - height));
  await page.screenshot({ path, clip: { x: 0, y, width, height } });
}

test.describe("presence dell'organizzazione, a schermo", () => {
  test("PRESENCE-01: due colleghi visti ora sono due pallini accesi sulla pagina dell'org", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    const ora = Date.now();
    await stubIdentity(page, [
      membro("io", "Io", ora),          // you do not count yourself
      membro("a", "Anna", ora - 30_000),
      membro("b", "Bruno", ora - 60_000),
      membro("c", "Carla", ora - 3_600_000), // an hour ago: past the threshold
    ]);
    await page.goto("/");

    const org = await openOrgs(page);
    await expect(org).toContainText("Acme Group");
    // Four members, and only the two others seen now wear the dot: never you.
    await expect(org.locator(MEMBERS)).toHaveCount(4);
    await expect(org.locator(ONLINE)).toHaveCount(2);
    await expect(org.getByTestId("org-member-online-a")).toBeVisible();
    await expect(org.getByTestId("org-member-online-b")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "presence-due.png") });
  });

  test("PRESENCE-02: da solo, nessun pallino si accende", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    // You are the only member: nobody is counted as present, yourself included.
    await stubIdentity(page, [membro("io", "Io", Date.now())]);
    await page.goto("/");
    const org = await openOrgs(page);
    await expect(org.locator(MEMBERS)).toHaveCount(1);
    await expect(org.locator(ONLINE)).toHaveCount(0);
  });

  test("PRESENCE-03: un membro senza dispositivi vivi vale null, non il 1970", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    // `lastSeenAt: null` means "unknown": listed, never marked as here.
    await stubIdentity(page, [
      membro("io", "Io", Date.now()),
      membro("a", "Anna", null),
    ]);
    await page.goto("/");
    const org = await openOrgs(page);
    await expect(org.locator(MEMBERS)).toHaveCount(2);
    await expect(org.locator(ONLINE)).toHaveCount(0);
  });

  test("PRESENCE-04: il profilo apre la gestione dell'org, e da lì si torna", async ({ page }) => {
    await stubIdentity(page, [membro("io", "Io", Date.now())]);
    await page.goto("/");
    const org = await openOrgs(page);
    await page.getByTestId("organization-back").click();
    await expect(page.getByTestId("self-profile")).toBeVisible();
    await expect(org).toHaveCount(0);
  });

  test("PRESENCE-06: la pagina dell'org elenca ANCHE chi non è online", async ({ page }) => {
    // It is half the reason the page gets opened: looking for somebody who is
    // not here right now.
    const ora = Date.now();
    await stubIdentity(page, [
      membro("io", "Io", ora),
      membro("a", "Anna", ora - 30_000),
      membro("c", "Carla", ora - 3_600_000), // past the threshold: there, but dark
    ], "io", [
      { id: "io", displayName: "Io", isMe: true },
      { id: "a", displayName: "Anna Rossi", isMe: false },
      { id: "c", displayName: "Carla Bianchi", isMe: false },
    ]);
    await page.goto("/");
    const org = await openOrgs(page);
    await expect(org.locator(MEMBERS)).toHaveCount(3);
    await expect(org.locator(ONLINE)).toHaveCount(1);
    await expect(org).toContainText("Carla");
  });

  test("PRESENCE-05: un amico online è una chip in fondo, e il profilo apre gli amici", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    const ora = Date.now();
    await stubIdentity(page, [
      membro("io", "Io", ora),
      membro("a", "Anna", ora - 30_000),
    ], "io", [
      { id: "io", displayName: "Io", isMe: true },
      { id: "a", displayName: "Anna Rossi", isMe: false },
    ], [
      // A FRIEND, and not merely a colleague: the chips read the friendship
      // graph, so sharing a group with somebody does not put their face on
      // the band. That is the whole point of the change.
      { id: "a", displayName: "Anna Rossi", lastSeenAt: ora - 30_000 },
    ]);
    await page.goto("/");

    // ONE CHIP, HER NAME ON IT: a person who is here is drawn, not counted.
    const chips = page.getByTestId("friend-chips");
    await expect(chips).toBeVisible({ timeout: 20000 });
    await expect(chips.getByTestId("friend-chip")).toHaveCount(1);
    // The name is the last span of the chip: the first is the face, which
    // spells her initials when there is no picture.
    await expect(chips.getByTestId("friend-chip").locator("span").last()).toHaveText("Anna");
    await expect(chips.getByTestId("friend-chip")).toHaveAttribute("aria-label", "Anna Rossi");
    // And the friends panel of the profile marks the same person as here.
    const panel = await openFriends(page);
    await expect(page.getByTestId("profile-pane")).toBeVisible();
    await expect(panel.getByTestId("friend-online-a")).toBeVisible();
    await page.screenshot({ path: join(SHOTS, "amici-online.png") });
  });

  /**
   * THE BAND IS TWO THINGS, MEASURED: the chips above, the card below, and the
   * card as wide as the column.
   *
   * This test used to pin three glyphs to one box and one line, because the
   * band was three subjects and the fault it caught (2026-08-21) was three
   * rows of three different heights. There is one subject at the foot now,
   * the card, and the thing worth pinning is what STATUSLINE-04 says about
   * it: it spans the column (a narrower card is a chip again), the chips sit
   * ABOVE it on a single line (a chip beside the card is the old band coming
   * back), and the two do not overlap.
   *
   * It is measured on a populated app on purpose. The earlier evidence was
   * withdrawn because it showed the empty state of the app, column blank from
   * y=122 to y=686 and the band hanging off nothing. A band photographed over
   * a deserted column does not show the work.
   */
  test("PRESENCE-08: le chip stanno sopra la card, e la card è larga quanto la colonna", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    const seeded: string[] = [];
    for (const nome of ["Rilascio", "Anteprime", "Presenza"]) {
      const t = await createTopic(request, `${nome} ${Date.now()}`);
      seeded.push(t.id);
    }

    const ora = Date.now();
    await stubIdentity(page, [
      membro("io", "Io", ora),
      membro("a", "Anna", ora - 30_000),
      membro("b", "Bruno", ora - 60_000),
    ], "io", [
      { id: "io", displayName: "Io", isMe: true },
      { id: "a", displayName: "Anna", isMe: false },
      { id: "b", displayName: "Bruno", isMe: false },
    ], [
      { id: "a", displayName: "Anna", lastSeenAt: ora - 30_000 },
      { id: "b", displayName: "Bruno", lastSeenAt: ora - 60_000 },
    ]);
    await page.goto("/");

    const fascia = page.getByTestId("identity-block");
    await expect(fascia).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("friend-chip")).toHaveCount(2, { timeout: 20000 });

    const geometry = await fascia.evaluate((el) => {
      const rect = (q: string) => {
        const r = el.querySelector(q)?.getBoundingClientRect();
        return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom) } : null;
      };
      const cs = getComputedStyle(el);
      return {
        inner: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
        row: rect('[data-testid="friend-chips"]'),
        card: rect('[data-testid="identity-me-profile"]'),
        chips: Array.from(el.querySelectorAll('[data-testid="friend-chip"]')).map((c) => {
          const r = c.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y) };
        }),
      };
    });

    expect(geometry.row).not.toBeNull();
    expect(geometry.card).not.toBeNull();
    // THE CARD SPANS THE COLUMN. Sub-pixel layout rounding is the only slack.
    expect(Math.abs(geometry.card!.w - geometry.inner), `card ${geometry.card!.w}px in a ${geometry.inner}px band`).toBeLessThanOrEqual(1);
    // THE CHIPS ARE ABOVE IT, on one line.
    expect(geometry.row!.bottom, `row ends at ${geometry.row!.bottom}, card starts at ${geometry.card!.y}`).toBeLessThanOrEqual(geometry.card!.y);
    const tops = geometry.chips.map((c) => c.y);
    expect(Math.max(...tops) - Math.min(...tops), `the chip row wrapped: tops at ${tops.join(", ")}`).toBeLessThanOrEqual(1);
    // AND THEY START WHERE THE CARD STARTS: one left edge for the whole band.
    expect(Math.abs(geometry.row!.x - geometry.card!.x), `row at x=${geometry.row!.x}, card at x=${geometry.card!.x}`).toBeLessThanOrEqual(1);

    const box = await fascia.boundingBox();
    if (box) {
      await page.screenshot({
        path: join(SHOTS, "fascia-allineata.png"),
        clip: { x: 0, y: Math.max(0, box.y - 40), width: Math.round(box.width + 24), height: Math.round(box.height + 56) },
      });
      // And the shot for the CARD: the whole column, not just the crop of the
      // band. A 279px-wide crop proves the measurement but is unrecognisable as
      // a thumbnail, and a thumbnail is how this evidence gets looked at. Ratio
      // below PREVIEW_CARD_MAX_RATIO (0.70).
      const width = 1000;
      const height = Math.min(680, Math.round(width * 0.66));
      await page.screenshot({
        path: join(SHOTS, "fascia-card.png"),
        clip: { x: 0, y: Math.max(0, Math.round(box.y + box.height + 24 - height)), width, height },
      });
    }

    for (const id of seeded) await deleteTopic(request, id).catch(() => {});
  });

  test("PRESENCE-09: la pagina Sistema porta il NUMERO di chi lavora, quello delle righe che elenca", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BGVIS-03" });
    // THE WORKING NUMBER COUNTS THE ROWS IT LISTS (BGVIS-03), not the presence
    // route's `workingSessions`. So the work is on screen as two chats answering,
    // served by the status snapshot the client polls, and the filter reads 2
    // against the route's 3.
    const ora = Date.now();
    await stubIdentity(page, [membro("io", "Io", ora)]);
    await page.route("**/api/system/presence", (r) =>
      r.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ openSessions: 12, workingSessions: 3, activeTasks: 2, focusProject: null }) }));
    const working = [
      await createTopic(request, `PRESENCE-09 a ${ora}`),
      await createTopic(request, `PRESENCE-09 b ${ora}`),
    ];
    try {
      await page.route("**/api/topics/streaming", (r) =>
        r.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify({ sessions: working.map((t) => ({ topicId: t.id, sessionKey: `k-${t.id}`, state: "streaming" })) }) }));
      await page.goto("/");
      const jobs = await openSystemPart(page, "agentsJobs");
      await expect(jobs.getByTestId("agents-jobs-filter-running-count")).toHaveText("2", { timeout: 20000 });
      await page.screenshot({ path: join(SHOTS, "segnali-chip.png") });
    } finally {
      for (const t of working) await deleteTopic(request, t.id).catch(() => {});
    }
  });

  test("PRESENCE-07: senza nessuno non c'è la riga delle chip, e il pannello amici spiega da dove vengono", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // The row is NOT drawn at zero: it is not the only way in. «But where are
    // the friends?» is answered by the profile's friends panel, for the very
    // person who has nobody yet.
    await stubIdentity(page, [membro("io", "Io", Date.now())], "io", [
      { id: "io", displayName: "Io", isMe: true },
    ]);
    await page.goto("/");
    await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("friend-chips")).toHaveCount(0);
    const panel = await openFriends(page);
    await expect(panel.getByTestId("friends-tab-empty")).toContainText("Apri il profilo di una persona e chiedi");
  });

  /**
   * A COLLEAGUE IS NOT A FRIEND, and the band has to know the difference.
   *
   * This is the regression the whole change is about: before it, the people at
   * the foot were fed by the organisation address book, so anybody sharing a
   * group with you appeared as one of "your people". The stub here gives an
   * organisation with a member who is online and NO friendship at all: no chip
   * on the band, nobody in the friends panel, and the colleague marked online
   * where they belong, on the group's page.
   */
  test("BAND-01: un collega online non è un amico, e non è una chip", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    const ora = Date.now();
    await stubIdentity(page, [
      membro("io", "Io", ora),
      membro("a", "Anna", ora - 30_000),
    ], "io", [
      { id: "io", displayName: "Io", isMe: true },
      { id: "a", displayName: "Anna Rossi", isMe: false },
    ], []);
    await page.goto("/");

    await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("friend-chips")).toHaveCount(0);
    const friends = await openFriends(page);
    await expect(friends.getByTestId("friends-tab-empty")).toBeVisible();
    // The colleague is still there, on the page that is about groups.
    await page.getByTestId("profile-organizations-open").click();
    const org = page.getByTestId("settings-page-organization");
    await expect(org.getByTestId("org-member-online-a")).toBeVisible({ timeout: 20000 });
  });

  /**
   * A REQUEST WAITING FOR YOU IS ANSWERED WHERE YOU SEE IT.
   *
   * The menu says it on the account row, and that row then opens straight on
   * the friends, where the request is a row with two buttons.
   */
  test("BAND-02: una richiesta di amicizia si vede sulla riga dell'account e si accetta dagli amici", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    const ora = Date.now();
    await stubIdentity(page, [membro("io", "Io", ora)], "io", [
      { id: "io", displayName: "Io", isMe: true },
    ], []);
    // The incoming list, on top of the empty graph the helper installed.
    await page.route("**/api/friendships", (r) =>
      r.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({
          friends: [],
          incoming: [{
            id: "b", displayName: "Bruno Verdi", email: null, githubLogin: null, github: null,
            stats: null, isMe: false, counts: null, viewerFollows: false, followsViewer: false,
            lastSeenAt: null, since: ora,
          }],
          outgoing: [],
        }) }));
    let accepted = false;
    await page.route("**/api/people/b/friend/accept", (r) => {
      accepted = true;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "friends" }) });
    });
    await page.goto("/");

    const menu = await openMenu(page);
    await expect(menu.getByTestId("account-requests")).toHaveText("1 da accettare", { timeout: 20000 });
    await clipShot(page, menu, join(SHOTS, "pannello-amici.png"));
    await menu.getByTestId("account-identity").click();
    const request = page.getByTestId("settings-request-b");
    await expect(request).toBeInViewport({ timeout: 20000 });
    await expect(request).toContainText("Bruno Verdi");
    await request.getByTestId("settings-friend-accept-b").click();
    await expect.poll(() => accepted).toBe(true);
  });

  /**
   * SIGNING IN, on an installation that has a service and no link: your row says
   * nobody is linked, and one press leads to the field, in sight.
   */
  test("BAND-03: in testa al menu c'è chi sei, e da lì si accede", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    await stubIdentity(page, [membro("io", "Io", Date.now())], "io", [
      { id: "io", displayName: "Io", isMe: true },
    ], []);
    await page.route("**/api/auth/account", (r) =>
      r.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({
          configured: true, linked: false, accountId: null, email: null,
          personId: "io", personName: "Io", linkedAt: null,
        }) }));
    let asked: string | null = null;
    await page.route("**/api/auth/account/code", (r) => {
      asked = (r.request().postDataJSON() as { email: string }).email;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    });
    await page.goto("/");

    const panel = await openMenu(page);
    // The menu says that nobody is signed in, on the name row itself.
    await expect(panel.getByTestId("account-line")).toContainText("Non collegato");
    // AND NOTHING ABOVE OR BELOW IT SAYS IT AGAIN. An «Account» heading sat
    // over the name, a label for what the face and the name already are; and
    // a «From this device» row sat under it, the device the devices level
    // lists (with «you are here») one gesture away. Asserted once the row
    // above is drawn, so the absence is read on a rendered block.
    await expect.soft(panel.getByText("Account", { exact: true })).toHaveCount(0);
    await expect(panel.getByText("Da questo dispositivo")).toHaveCount(0);

    await clipShot(page, panel, join(SHOTS, "pannello-account.png"));
    await panel.getByTestId("account-identity").click();
    const access = page.getByTestId("settings-section-people").getByTestId("account-signin");
    await expect(access.getByTestId("account-email")).toBeInViewport({ timeout: 15_000 });
    await access.getByTestId("account-email").fill("qualcuno@example.test");
    await access.getByTestId("account-send-code").click();
    await expect.poll(() => asked).toBe("qualcuno@example.test");
    // Second step, in the same place: the code field replaces the address one,
    // and the address stays in sight.
    await expect(access.getByTestId("account-code")).toBeFocused();
    await expect(access).toContainText("qualcuno@example.test");
    await access.getByText("Annulla").click();
    await expect(access.getByTestId("account-email")).toHaveValue("qualcuno@example.test");
  });

  /**
   * AND WITH NO ACCOUNT SERVICE THE MENU DOES NOT MENTION ACCOUNTS.
   *
   * The free plan is the product, not a mutilated version to apologise for in
   * a dropdown: no form, and no "not available here" either.
   */
  test("BAND-04: senza servizio degli account né il menu né la pagina ne parlano", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-01" });
    await stubIdentity(page, [membro("io", "Io", Date.now())], "io", [
      { id: "io", displayName: "Io", isMe: true },
    ], []);
    await page.route("**/api/auth/account", (r) =>
      r.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({
          configured: false, linked: false, accountId: null, email: null,
          personId: "io", personName: "Io", linkedAt: null,
        }) }));
    await page.goto("/");

    const panel = await openMenu(page);
    await expect(panel.getByTestId("account-identity")).toBeVisible();
    await expect(panel.getByTestId("account-line")).toHaveCount(0);
    // The name row IS that way: no second row under it saying «open your
    // profile» about what pressing the name already does.
    await expect(panel.getByText("Apri il tuo profilo")).toHaveCount(0);
    // AND NO DEVICE UNDER THE NAME. This is the plan the live installation
    // runs (no account service), and here the second line of the name row was
    // the device the session is named after: the duplicate of the devices
    // level, which marks it as the one you are on, one gesture away. The
    // address book knows the person, so the name row is the person's name
    // and nothing else.
    await expect(panel.getByTestId("account-identity")).toContainText("Io");
    await expect(panel.getByTestId("account-identity")).not.toContainText("Questo computer");
    await panel.getByTestId("account-identity").click();
    // The card first: an absence on a page not drawn yet proves nothing.
    await expect(page.getByTestId("settings-profile-card")).toContainText("Io", { timeout: 15_000 });
    await expect(page.getByTestId("account-signin")).toHaveCount(0);
  });
});
