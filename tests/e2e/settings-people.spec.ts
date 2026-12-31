/**
 * «Profile and plan» on the Settings page: every entry opened by its address,
 * its main gesture made and its effect read back, on fake data.
 *
 * @covers SETPAGE-09
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { axeViolations, openSettingsAt, shootSection, shortTargets, sidewaysOverflow } from "./helpers/settings-section-checks";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const NOW = Date.now();
const person = (id: string, displayName: string, extra: Record<string, unknown> = {}) => ({
  id, displayName, email: null, githubLogin: null, github: null, stats: null, isMe: false,
  counts: { followers: 0, following: 0 }, viewerFollows: false, followsViewer: false, lastSeenAt: null, ...extra,
});

const ENTRIES = ["profileCard", "plan", "friends", "organizations", "privacy", "outside"] as const;

interface World {
  empty: boolean;
  down: boolean;
  friends: ReturnType<typeof person>[];
  incoming: ReturnType<typeof person>[];
  privacy: Record<string, boolean>;
  team: boolean;
  token: string | null;
  discord: boolean;
  calls: string[];
}

/** Every read and write of the section, answered from one object. */
async function fake(page: Page, start: Partial<World> = {}): Promise<World> {
  const world: World = {
    empty: false, down: false, team: false, token: null, discord: false, calls: [],
    friends: [person("p2", "Bruno Prova", { lastSeenAt: NOW }), person("p3", "Dario Prova", { lastSeenAt: NOW - 26 * 3_600_000 })],
    incoming: [person("p4", "Carla Prova")],
    privacy: { showProfile: true, showStats: true, showEmail: false, showFollowers: true, showPresence: true },
    ...start,
  };
  const me = person("me", "Anna Prova", {
    isMe: true, email: "anna@prova.example", counts: { followers: 12, following: 9 },
    stats: { prompts: 1284, inputTokens: 0, outputTokens: 0, costCents: 0, ultimoPrompt: null },
  });
  const orgs = [
    { id: "g1", name: "Gruppo 1", logo_url: null, installation: true, members: 6 },
    { id: "g2", name: "Gruppo 2", logo_url: null, installation: false, members: 1 },
  ];
  /** A route that answers 500 while the world is down. */
  const on = (path: string | RegExp, answer: (method: string, body: Record<string, unknown>) => unknown) =>
    page.route((url) => (typeof path === "string" ? url.pathname === path : path.test(url.pathname)), async (route) => {
      const request = route.request();
      if (request.method() !== "GET") world.calls.push(`${request.method()} ${new URL(request.url()).pathname}`);
      if (world.down) return route.fulfill({ status: 500, json: { error: "down" } });
      const body = request.postData() ? JSON.parse(request.postData()!) as Record<string, unknown> : {};
      await route.fulfill({ json: answer(request.method(), body) as object, headers: { "Cache-Control": "no-store" } });
    });

  await on("/api/people", () => ({ people: [me] }));
  await on("/api/people/me/privacy", (method, body) => {
    if (method === "PATCH") Object.assign(world.privacy, body);
    return { privacy: world.privacy };
  });
  await on(/^\/api\/people\/me\/(followers|following)$/, () => ({ people: [] }));
  await on("/api/friendships", () => ({ friends: world.empty ? [] : world.friends, incoming: world.empty ? [] : world.incoming, outgoing: [] }));
  await on(/^\/api\/people\/[^/]+\/friend\/(accept|decline)$/, () => {
    world.friends = [...world.friends, ...world.incoming];
    world.incoming = [];
    return { state: "friends" };
  });
  await on("/api/auth/account", () => ({ configured: true, linked: true, accountId: "a1", email: "anna@prova.example", personId: "me", personName: "Anna Prova", syncedAt: NOW }));
  await on("/api/auth/orgs", () => ({ orgs: world.empty ? [] : orgs }));
  await on(/^\/api\/auth\/orgs\/[^/]+\/members$/, () => ({
    members: [
      { id: "me", name: "Anna Prova", email: null, role: "owner", devices: 1, owner: true, blocked: false, lastSeenAt: Date.now() },
      { id: "p2", name: "Bruno Prova", email: null, role: "member", devices: 1, owner: false, blocked: false, lastSeenAt: Date.now() },
    ],
  }));
  await on("/api/license", (method) => {
    if (method === "PUT") world.team = true;
    if (method === "DELETE") world.team = false;
    return { plan: world.team ? "team" : "free", seats: world.team ? 4 : 1, remoteAccess: world.team, expiresAt: null, reason: world.team ? "valid" : "no_token", installationId: "installazione-di-prova" };
  });
  await on("/api/billing", () => ({ configured: true, webhookConfigured: true, installationId: "installazione-di-prova" }));
  await on("/api/auth/relay", () => ({ enabled: false, baseUrl: null, relayId: null }));
  await on("/api/profile/discord", () => ({
    status: { enabled: world.discord, connection: world.discord ? "connected" : "off", level: "activity", user: null, lastError: null, applicationName: null },
    preview: { minimal: null, activity: null, detailed: null },
  }));
  await on("/api/app-settings/profile-token", (method) => {
    world.token = method === "DELETE" ? null : "gettone-di-prova";
    return { ok: true, token: world.token };
  });
  // The other settings are the server's own: only the token and the Discord switch are ours.
  await page.route((url) => url.pathname === "/api/app-settings", async (route) => {
    const request = route.request();
    if (world.down) return route.fulfill({ status: 500, json: { error: "down" } });
    if (request.method() === "PUT") {
      const body = request.postDataJSON() as { discordPresenceEnabled?: boolean };
      if (body.discordPresenceEnabled === undefined) return route.fallback();
      world.discord = body.discordPresenceEnabled;
      return route.fulfill({ json: { ok: true, settings: {} } });
    }
    const real = await (await route.fetch()).json() as { settings: Record<string, unknown> };
    await route.fulfill({ json: { settings: { ...real.settings, profileShareToken: world.token } } }).catch(() => {});
  });
  return world;
}

const entry = (page: Page, id: string) => page.locator(`[data-testid="settings-pane"] [data-setting="${id}"]`);

test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

test("SETPAGE-09: every entry has its address, and the card opens the Profile", async ({ page }) => {
  await fake(page);
  await goToApp(page);
  for (const id of ENTRIES) {
    await openSettingsAt(page, `people/${id}`);
    await expect(entry(page, id)).toBeInViewport();
    await expect(entry(page, id)).toHaveAttribute("data-lit", "true");
  }
  await openSettingsAt(page, "people/profileCard");
  await expect(page.getByTestId("settings-profile-card")).toContainText("Anna Prova");
  await expect(page.getByTestId("settings-profile-line")).toHaveText("Collegato come anna@prova.example");
  await page.getByTestId("settings-profile-edit").click();
  await expect(page.getByTestId("self-profile")).toBeVisible();
});

test("SETPAGE-09b: a licence is pasted, read back as Team, and removed after the question", async ({ page }) => {
  const world = await fake(page);
  await goToApp(page);
  await openSettingsAt(page, "people/plan");
  const current = page.getByTestId("settings-plan-current");
  await expect(current).toContainText("Piano gratuito");
  await expect(page.getByTestId("settings-plan-buy")).toBeVisible();
  await page.getByTestId("settings-plan-paste").click();
  await page.getByTestId("settings-plan-token").fill("licenza-di-prova");
  await page.getByTestId("settings-plan-activate").click();
  await expect(current).toContainText("Piano team · 4 posti");
  await expect(page.getByTestId("settings-plan-token")).toHaveCount(0);
  await page.getByTestId("settings-plan-remove").click();
  const question = page.getByRole("dialog", { name: "Togli la licenza" });
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Conferma" }).click();
  await expect(current).toContainText("Piano gratuito");
  expect(world.calls).toContain("DELETE /api/license");
});

test("SETPAGE-09c: a request is accepted, and the counters and the search lead into the Profile", async ({ page }) => {
  await fake(page);
  await goToApp(page);
  await openSettingsAt(page, "people/friends");
  await expect(page.getByTestId("settings-friend-p2")).toContainText("Qui adesso");
  await expect(page.getByTestId("settings-friend-p3")).toContainText("Visto ieri");
  await page.getByTestId("settings-friend-accept-p4").click();
  await expect(page.getByTestId("settings-request-p4")).toHaveCount(0);
  await expect(page.getByTestId("settings-friend-p4")).toContainText("Carla Prova");
  await expect(page.getByTestId("settings-following")).toContainText("9");
  await expect(page.getByTestId("settings-followers")).toContainText("12");
  for (const [door, panel] of [["settings-following", "following"], ["settings-followers", "followers"], ["settings-people-find", "people"]] as const) {
    await openSettingsAt(page, "people/friends");
    await page.getByTestId(door).click();
    await expect(page.getByTestId(`profile-${panel}-panel`)).toBeVisible();
  }
});

test("SETPAGE-09d: «Gestisci» opens the page of that organization, not of the first", async ({ page }) => {
  await fake(page);
  await goToApp(page);
  await openSettingsAt(page, "people/organizations");
  await expect(page.getByTestId("settings-org-g1")).toContainText("6 persone, 1 qui adesso");
  await expect(page.getByTestId("settings-org-g2")).toContainText("1 persona");
  await page.getByTestId("settings-org-manage-g2").click();
  await expect(page.getByTestId("settings-page-organization")).toBeVisible();
  await expect(page.getByTestId("identity-orgs")).toContainText("Gruppo 2");
});

test("SETPAGE-09e: a privacy switch is written, redraws the card, and stays after a reload", async ({ page }) => {
  const world = await fake(page);
  await goToApp(page);
  await openSettingsAt(page, "people/privacy");
  const preview = page.getByTestId("settings-privacy-preview");
  await expect(preview).toContainText("follower");
  await page.getByTestId("settings-privacy-showFollowers").click();
  await expect(preview).not.toContainText("follower");
  expect(world.privacy.showFollowers).toBe(false);
  await page.reload();
  await expect(page.getByTestId("settings-privacy-showFollowers")).toHaveAttribute("aria-checked", "false");
});

test("SETPAGE-09f: the public page is published and the Discord presence switched on", async ({ page }) => {
  const world = await fake(page);
  await goToApp(page);
  await openSettingsAt(page, "people/outside");
  await expect(page.getByTestId("settings-public-page")).toContainText("Non pubblicata");
  await page.getByTestId("settings-public-publish").click();
  await expect(page.getByTestId("settings-public-copy")).toBeVisible();
  expect(world.token).toBe("gettone-di-prova");
  await page.getByTestId("settings-discord").click();
  await expect(page.getByTestId("settings-discord-state")).toHaveText("Collegato");
  await expect(page.getByTestId("settings-discord")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("settings-outside-more").click();
  await expect(page.getByTestId("profile-outside-panel")).toBeVisible();
});

test("SETPAGE-09g: with nobody and nothing, each list says what to do", async ({ page }) => {
  await fake(page, { empty: true });
  await goToApp(page);
  await openSettingsAt(page, "people/friends");
  await expect(page.getByTestId("settings-friends-empty")).toContainText("Trova persone");
  await expect(page.getByTestId("settings-orgs-empty")).toContainText("Non sei in nessuna organizzazione");
});

test("SETPAGE-09h: a read that fails says «Riprova», and the retry brings the data", async ({ page }) => {
  const world = await fake(page, { down: true });
  await goToApp(page);
  await openSettingsAt(page, "people/profileCard");
  const blocks = ["profile", "plan", "friends", "orgs", "privacy", "public", "discord"];
  for (const block of blocks) await expect(page.getByTestId(`settings-${block}-failed`), block).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("settings-orgs-empty")).toHaveCount(0);
  await expect(page.getByTestId("settings-friends-empty")).toHaveCount(0);
  world.down = false;
  for (const block of ["plan", "friends", "orgs", "profile", "public"]) {
    await page.getByTestId(`settings-${block}-again`).click();
    await expect(page.getByTestId(`settings-${block}-failed`), block).toHaveCount(0);
  }
  await expect(page.getByTestId("settings-privacy-failed")).toHaveCount(0);
  // Discord reads itself again every five seconds: no press needed, and one would race it.
  await expect(page.getByTestId("settings-discord-failed")).toHaveCount(0, { timeout: 12_000 });
  await expect(page.getByTestId("settings-profile-card")).toContainText("Anna Prova");
});

/** Thirty friends and a name no row can hold. */
const LONG = "Anna Maria Vittoria Prova Dal Nome Lunghissimo Che Non Finisce Mai E Poi Ancora";
const crowd = Array.from({ length: 30 }, (_, i) => person(`c${i}`, i === 0 ? LONG : `Persona Prova ${i}`, { lastSeenAt: NOW - i * 3_600_000 }));

for (const width of [390, 834, 1440, 3440]) {
  test.describe(`at ${width}`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width < 1000, isMobile: width < 500 });
    test(`SETPAGE-09i: nothing sticks out, fingers have 44px and axe finds nothing`, async ({ page }) => {
      await fake(page, { friends: crowd });
      await goToApp(page);
      await openSettingsAt(page, "people/friends");
      await expect(page.getByTestId("settings-friend-c29")).toBeAttached();
      await openSettingsAt(page, "people/plan");
      await page.getByTestId("settings-plan-paste").click();
      for (const id of ENTRIES) await expect(entry(page, id)).toBeVisible();
      await expect(page.getByTestId("settings-privacy-preview")).toBeVisible();
      expect(await sidewaysOverflow(page)).toEqual([]);
      if (width < 1000) expect(await shortTargets(page)).toEqual([]);
      expect(await axeViolations(page)).toEqual([]);
    });
  });
}

// The pictures are taken only when SETTINGS_SHOTS names a folder.
for (const [width, height] of (process.env.SETTINGS_SHOTS ? [[1440, 2300], [834, 2300], [390, 3000]] as const : [])) {
  test(`SETPAGE-09j: the evidence pictures at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await fake(page);
    await goToApp(page);
    await openSettingsAt(page, "people/profileCard");
    await expect(page.getByTestId("settings-privacy-preview")).toBeVisible();
    await expect(page.getByTestId("settings-org-g1")).toBeVisible();
    await expect(entry(page, "profileCard")).not.toHaveAttribute("data-lit", "true");
    await shootSection(page, "profilo-e-piano", width, height);
  });
}
