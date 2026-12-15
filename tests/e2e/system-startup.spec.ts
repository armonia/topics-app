/**
 * SESSION STARTUP (openspec contesto-e-memoria, T1).
 *
 * STARTUP-01: System > Harness shows what a new Claude Code session reads
 * before its first word: the exact total with its session and time, one bar
 * split by group, each group's rows heaviest first, a picker over the last
 * sessions, and at 375 px one column with no horizontal scroll. Without a
 * recorded request it says the measure is missing and which version records it.
 * STARTUP-02: switching a tool server off and setting a skill to "name only"
 * writes exactly those two keys, the rows say so, and a reload keeps them.
 * The session that starts after the cut is read from the same section, next
 * to the one before it: the number before and after the cut.
 *
 * Every `/api` route is faked with `page.route`: no real settings file is
 * touched. The switch route is faked by a mock that keeps the settings in
 * memory and answers them back, the way the real route does; that the file
 * keeps every other byte and gets a backup copy is the route's own test
 * (`server/routes/harness-startup.test.ts`).
 *
 * The clips land in `videos/system/STARTUP-01.webm` and `STARTUP-02.webm`; the
 * section at 375, 768, 1440 and 3440 px, and the number before and after the
 * cut, are screenshots in the test's output folder.
 *
 * @covers CTX-START-01
 * @covers CTX-START-02
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { VIDEO_ON } from "./video-evidence";
import type { HarnessStartupResponse, HarnessStartupSettings, HarnessStartupSwitch, Startup, StartupLayer } from "../../shared/harness-startup";

hermetic(test);
test.use({ video: VIDEO_ON });

const VIDEO_DIR = resolve(__dirname, "../../videos/system");

const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

const layer = (group: StartupLayer["group"], kind: StartupLayer["kind"], id: string, label: string, tokens: number, extra: Partial<StartupLayer> = {}): StartupLayer =>
  ({ id, group, kind, label, chars: Math.round(tokens * 2.9), tokens, ...extra });
const server = (name: string, tokens: number) => layer("tools", "tool-server", `tools:${name}`, name, tokens, { deny: `mcp__${name}` });
const file = (path: string, tokens: number, kind: "instruction-file" | "memory-index" = "instruction-file") =>
  layer(kind === "memory-index" ? "memory" : "instructions", kind, `${kind === "memory-index" ? "memory" : "instructions"}:${path}`, path.split("/").slice(-2).join("/"), tokens, { path });

const SKILLS = [["pdf", 1640], ["xlsx", 1520], ["docx", 1400], ["pptx", 1320], ["deep-research", 1200], ["code-review", 840], ["simplify", 640]] as const;
const BASE_TOOLS = [["Agent", 3900], ["Bash", 3400], ["TodoWrite", 2100], ["Edit", 1500], ["Read", 1300], ["Write", 900], ["WebFetch", 700], ["Grep", 650], ["Glob", 450]] as const;

/** Shaped on a real measure (02/12): 57 tools from 9 servers, 3 instruction files and a memory index. */
const LAYERS: StartupLayer[] = [
  layer("harness", "harness", "harness", "harness", 16_200),
  layer("tools", "builtin-tools", "tools:builtin", "builtin", 14_900, { items: BASE_TOOLS.map(([name, tokens]) => ({ name, tokens })) }),
  server("Claude_Browser", 8_020),
  server("claude-artifacts", 8_010),
  server("Simulator", 3_500),
  server("session-turn", 2_760),
  server("visualize", 1_450),
  server("session-control", 1_310),
  server("drive", 710),
  server("terminal", 450),
  file("/home/demo/.claude/CLAUDE.md", 6_280),
  file("/home/demo/.claude/setup/TOOLS.md", 6_420),
  file("/home/demo/.claude/private/today.md", 800),
  file("/home/demo/.claude/projects/app/memory/MEMORY.md", 9_230, "memory-index"),
  layer("listings", "skills", "listings:skills", "skills", 8_560, { items: SKILLS.map(([name, tokens]) => ({ name, tokens })) }),
  layer("listings", "deferred-tools", "listings:deferred", "deferred", 3_050),
  layer("listings", "agents", "listings:agents", "agents", 1_480),
  layer("listings", "mcp-instructions", "listings:mcp:claude-in-chrome", "claude-in-chrome", 1_210),
  layer("style", "style", "style:Explanatory", "Explanatory", 3_010),
  layer("hooks", "hook", "hooks:context-hook", "context-hook", 1_890),
  layer("hooks", "hook", "hooks:session-neighbours.py", "session-neighbours.py", 150),
  layer("prompt", "prompt", "prompt", "prompt", 6_873),
];
const TOTAL = LAYERS.reduce((sum, l) => sum + l.tokens, 0);

const LATEST: Startup = {
  harness: "claude-code", session: "987f6dbf-a4a4-4042-96f2-6bf3cdfa4ee8", at: "2026-12-02T18:46:00.000Z",
  cwd: "/home/demo/Projects/topics-app", version: "2.1.334", model: "claude-opus", total: TOTAL, estimated: false, layers: LAYERS,
};
/** The session after the cut: the browser server is gone, and the pdf skill is down to its name. */
const PDF_NAME_ONLY = 15;
const AFTER_CUT: Startup = (() => {
  const pdfSaved = SKILLS.find(([name]) => name === "pdf")![1] - PDF_NAME_ONLY;
  const layers = LAYERS.filter((l) => l.id !== "tools:Claude_Browser").map((l) => (l.kind !== "skills" ? l : {
    ...l,
    tokens: l.tokens - pdfSaved,
    items: l.items!.map((item) => (item.name === "pdf" ? { ...item, tokens: PDF_NAME_ONLY } : item)),
  }));
  return {
    ...LATEST, session: "5b1e0c2d-7f3a-4e8b-9c6d-1a2b3c4d5e6f", at: "2026-12-02T19:30:00.000Z",
    total: layers.reduce((sum, l) => sum + l.tokens, 0), layers,
  };
})();
const OLDER: Startup = {
  ...LATEST, session: "2879acdd-036c-410b-a7e9-fe6f3a6afa11", at: "2026-12-01T09:10:00.000Z", cwd: "/home/demo/Projects/site",
  total: 84_000, layers: [layer("harness", "harness", "harness", "harness", 50_000), server("Claude_Browser", 34_000)],
};

const PERSONA = { layers: [{ name: "base", tokens: 1200 }, { name: "rules", tokens: 800 }, { name: "profile", tokens: 100 }, { name: "identity", tokens: 200 }, { name: "agent", tokens: 0 }] };
const REG = {
  health: { ok: true, text: "ok" }, routes: [], issues: [],
  agents: [{ id: "main", name: "Alpha", job: "Role", workspace: "/tmp/main", persona: { "IDENTITY.md": "# Alpha", "SOUL.md": "" }, accounts: [], chats: [], jobs: [], model: { engine: null, perChannel: {} } }],
};

interface Stage {
  posts: HarnessStartupSwitch[];
  settings: () => HarnessStartupSettings;
  /** A new session recorded its request: it becomes the latest one, the others stay in the picker. */
  record: (s: Startup) => void;
}

/** Fakes every route the System page reads; `latest: null` is a home where no session recorded its request. */
async function stage(page: Page, opts: { latest?: Startup | null; failSkill?: string } = {}): Promise<Stage> {
  let settings: HarnessStartupSettings = { deny: ["Bash(rm -rf:*)", "mcp__old-notes"], skillOverrides: { "simplify": "user-invocable-only" } };
  const posts: HarnessStartupSwitch[] = [];
  const latest = opts.latest === undefined ? LATEST : opts.latest;
  const sessions: Startup[] = latest ? [latest, OLDER] : [];

  await page.route("**/api/agent-config", (r) => r.fulfill(json(REG)));
  await page.route("**/api/agent-config/persona**", (r) => r.fulfill(json(PERSONA)));
  await page.route("**/api/agent-channels**", (r) => r.fulfill(json({ titles: {}, days: 7, rows: [], turns: [] })));
  await page.route("**/api/hub/**", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: [], count: 0, types: [] })));
  await page.route("**/api/agent-tools", (r) => r.fulfill(json({ mcp: [], skills: [], clis: [], sources: [], agents: [], tokenWeight: { alwaysOn: 1200, onDemand: 400 } })));
  await page.route("**/api/memory-stores", (r) => r.fulfill(json({ stores: [], problems: [] })));
  await page.route("**/api/harness-startup**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith("/switch")) {
      const body = request.postDataJSON() as HarnessStartupSwitch;
      posts.push(body);
      if ("skill" in body && body.skill === opts.failSkill) return route.fulfill(json({ error: "settings.json is not valid JSON" }, 409));
      if ("deny" in body) {
        const rest = settings.deny.filter((d) => d !== body.deny);
        settings = { ...settings, deny: body.on ? rest : [...rest, body.deny] };
      } else {
        const rest = Object.fromEntries(Object.entries(settings.skillOverrides).filter(([name]) => name !== body.skill));
        settings = { ...settings, skillOverrides: body.state === "on" ? rest : { ...rest, [body.skill]: body.state } };
      }
      return route.fulfill(json({ ok: true, changed: true, backup: "/home/demo/.claude/backups/topics-harness/settings.json.bak", settings }));
    }
    const asked = url.searchParams.get("session");
    const other = url.searchParams.get("harness");
    if (other === "jcode") {
      const missing: HarnessStartupResponse = { harness: "jcode", switchable: false, latest: null, recent: [], settings: { deny: [], skillOverrides: {} }, settingsInvalid: false, serverNames: {}, recordedSince: "2.1.334", missing: { reason: "no-request", how: "enable request recording in jcode" } };
      return route.fulfill(json(missing));
    }
    if (other === "codex") {
      const codex: Startup = {
        harness: "codex", session: "rollout-demo", at: "2026-12-01T10:00:00Z", cwd: "/work/demo", version: null, model: null, total: 2000, estimated: false,
        layers: [
          { id: "harness", group: "harness", kind: "harness", label: "harness", chars: 6000, tokens: 1200 },
          { id: "instructions:/work/demo", group: "instructions", kind: "instruction-file", label: "AGENTS.md", chars: 3000, tokens: 700, path: "/work/demo/AGENTS.md", conflicts: ["two rules disagree on commit language"] },
          { id: "prompt", group: "prompt", kind: "prompt", label: "prompt", chars: 300, tokens: 100 },
        ],
      };
      const codexAnswer: HarnessStartupResponse = { harness: "codex", switchable: false, latest: codex, recent: [{ session: codex.session, at: codex.at, total: 2000, estimated: false, cwd: codex.cwd }], settings: { deny: [], skillOverrides: {} }, settingsInvalid: false, serverNames: {}, recordedSince: "2.1.334" };
      return route.fulfill(json(codexAnswer));
    }
    const answer: HarnessStartupResponse = {
      harness: "claude-code",
      switchable: true,
      latest: (asked ? sessions.find((s) => s.session === asked) : sessions[0]) ?? null,
      recent: sessions.map((s) => ({ session: s.session, at: s.at, total: s.total, estimated: s.estimated, cwd: s.cwd })),
      settings,
      settingsInvalid: false,
      serverNames: {},
      recordedSince: "2.1.334",
    };
    return route.fulfill(json(answer));
  });
  await openHarness(page);
  return { posts, settings: () => settings, record: (s) => { sessions.unshift(s); } };
}

async function openHarness(page: Page) {
  await goToApp(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await expect(page.getByTestId("system-pane")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("system-nav-harness").click();
  await expect(page.getByTestId("startup")).toBeVisible();
}

/** Closes the page to finish its clip, then keeps it under `videos/system/`. */
async function keepClip(page: Page, name: string) {
  const video = page.video();
  await page.close();
  mkdirSync(VIDEO_DIR, { recursive: true });
  // `saveAs` and not `path()`: with the browser on another machine the file is not local until it is saved.
  await video?.saveAs(join(VIDEO_DIR, `${name}.webm`));
}

const rowKeys = (page: Page, group: string) => page.locator(`[data-testid="startup-group-${group}"] [data-testid="startup-row"]`).evaluateAll((rows) => rows.map((r) => r.getAttribute("data-key")));
const byWeight = (group: string) => LAYERS.filter((l) => l.group === group).sort((a, b) => b.tokens - a.tokens).map((l) => l.id);

test("vedere da cosa parte una sessione (STARTUP-01)", async ({ page }, info) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await stage(page);

  await expect(page.getByTestId("startup-total")).toHaveText(TOTAL.toLocaleString("it-IT"));
  await expect(page.getByTestId("startup-total")).toHaveAttribute("data-estimated", "false");
  await expect(page.getByTestId("startup-total-kind")).toContainText("esatto");
  await expect(page.getByTestId("startup-from")).toContainText("topics-app");
  await expect(page.getByTestId("startup-from")).toContainText("dic");

  for (const group of ["harness", "tools", "instructions", "memory", "listings", "style", "hooks", "prompt"]) {
    await expect(page.getByTestId(`startup-bar-${group}`)).toBeVisible();
    await expect(page.getByTestId(`startup-group-${group}`)).toBeVisible();
  }
  await expect(page.getByTestId("startup-legend")).toContainText("Strumenti");

  // One row per server, per instruction file and for the memory index, heaviest first.
  expect(await rowKeys(page, "tools")).toEqual([...byWeight("tools"), "deny:mcp__old-notes"]);
  expect(await rowKeys(page, "instructions")).toEqual(byWeight("instructions"));
  expect(await rowKeys(page, "memory")).toEqual(byWeight("memory"));
  const memory = page.locator('[data-testid="startup-group-memory"] [data-testid="startup-row"]');
  await expect(memory.getByTestId("startup-row-where")).toContainText("MEMORY.md");
  await expect(memory.getByTestId("startup-where-memory")).toBeVisible();
  await expect(page.getByTestId("startup-next-session")).toHaveText("Le modifiche valgono dalla prossima sessione.");

  // The picker reads another of the last sessions.
  await page.getByTestId("startup-pick").click();
  await page.getByRole("option").nth(1).click();
  await expect(page.getByTestId("startup")).toHaveAttribute("data-session", OLDER.session);
  await expect(page.getByTestId("startup-total")).toHaveText(OLDER.total.toLocaleString("it-IT"));
  await expect(page.getByTestId("startup-from")).toContainText("site");
  await page.getByTestId("startup-pick").click();
  await page.getByRole("option").first().click();
  await expect(page.getByTestId("startup")).toHaveAttribute("data-session", LATEST.session);

  for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
    // Crossing the phone width remounts the pane in the phone shell: wait for the section to be back.
    await page.setViewportSize({ width, height });
    await expect(page.getByTestId("startup-bar")).toBeVisible();
    await expect(page.getByTestId("startup-group-tools")).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const main = document.querySelector('[data-testid="system-pane"] main');
      const startup = document.querySelector('[data-testid="startup"]');
      return document.documentElement.scrollWidth <= window.innerWidth
        && !!main && main.scrollWidth <= main.clientWidth
        && !!startup && startup.getBoundingClientRect().right <= window.innerWidth;
    }), { message: `horizontal scroll at ${width}px` }).toBe(true);
    // The section sits below the other Harness cards: the shot starts at its title, not at the top of the page.
    await page.getByTestId("startup").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await expect(page.getByTestId("startup-total")).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`avvio-sessioni-${width}.jpg`), type: "jpeg", quality: 80 });
  }
  await keepClip(page, "STARTUP-01");
});

test("nella colonna più stretta i nomi restano leggibili e niente esce di lato (STARTUP-01)", async ({ page }, info) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-01" });
  // 768 px with the sidebar open leaves the section about 250 px: forced here, so the case does not
  // depend on the sidebar's state in this run.
  await page.setViewportSize({ width: 1440, height: 900 });
  await stage(page);
  await page.addStyleTag({ content: '[data-testid="startup"] { max-width: 252px; }' });
  for (const kind of ["skills", "builtin-tools"]) {
    const expand = page.getByTestId(`startup-expand-${kind}`).getByRole("button");
    await expand.click();
    await expect(expand).toHaveAttribute("aria-expanded", "true");
  }
  const measure = await page.getByTestId("startup").evaluate((root) => {
    const box = root.getBoundingClientRect();
    const outside = [...root.querySelectorAll("*")].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && (r.right > box.right + 1 || r.left < box.left - 1);
    }).length;
    const labels = [...root.querySelectorAll('[data-testid^="startup-expand-"] button span.min-w-0')].map((e) => e.getBoundingClientRect().width);
    return { width: box.width, scrolls: root.scrollWidth > root.clientWidth, outside, labels };
  });
  expect(measure.width).toBeLessThanOrEqual(252);
  expect(measure.scrolls).toBe(false);
  expect(measure.outside).toBe(0);
  // The name of an expandable row keeps room for its words, not a sliver.
  for (const w of measure.labels) expect(w).toBeGreaterThan(90);
  // The three skill states stay whole on their own line.
  const states = page.locator('[data-testid="startup-skill"][data-skill="pdf"] [role="radio"]');
  for (let i = 0; i < 3; i++) {
    expect(await states.nth(i).evaluate((e) => { const t = e.querySelector(".truncate") ?? e; return t.scrollWidth <= t.clientWidth; })).toBe(true);
  }
  await page.getByTestId("startup").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("avvio-sessioni-colonna-stretta.jpg"), type: "jpeg", quality: 80 });
});

test("altri harness: Codex misurato, jcode dice cosa manca, nessun interruttore (STARTUP-01)", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-03" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await stage(page);
  await page.getByTestId("startup-harness").click();
  await page.getByRole("option", { name: "Codex" }).click();
  await expect(page.getByTestId("startup-total")).toHaveText(/2.000|2,000|2000/);
  await expect(page.getByTestId("startup-row-conflict")).toContainText("two rules disagree");
  await expect(page.getByTestId("startup-measure-only")).toBeVisible();
  await expect(page.locator("[data-testid^=startup-switch-]")).toHaveCount(0);
  await page.getByTestId("startup-harness").click();
  await page.getByRole("option", { name: "jcode" }).click();
  await expect(page.getByTestId("startup-missing")).toContainText("manca la richiesta registrata");
});

test("senza una richiesta registrata dice che la misura manca (STARTUP-01)", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await stage(page, { latest: null });
  await expect(page.getByTestId("startup-missing")).toContainText("2.1.334");
  await expect(page.getByTestId("startup-total")).toHaveCount(0);
  await expect(page.getByTestId("startup-bar")).toHaveCount(0);
});

test("spegnere un server e accorciare una skill (STARTUP-02)", async ({ page }, info) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-02" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const { posts, settings, record } = await stage(page);
  const before = settings();

  const browserRow = page.locator('[data-testid="startup-row"][data-key="tools:Claude_Browser"]');
  await expect(browserRow).toHaveAttribute("data-on", "true");
  await page.getByTestId("startup-switch-mcp__Claude_Browser").click();
  await expect(browserRow).toHaveAttribute("data-on", "false");
  await expect(browserRow.getByTestId("startup-row-next")).toHaveText("spento, dalla prossima sessione");

  const expandSkills = page.getByTestId("startup-expand-skills").getByRole("button");
  await expect(expandSkills).toHaveAttribute("aria-expanded", "false");
  await expandSkills.click();
  await expect(expandSkills).toHaveAttribute("aria-expanded", "true");
  const pdf = page.locator('[data-testid="startup-skill"][data-skill="pdf"]');
  await expect(pdf).toHaveAttribute("data-state", "on");
  await page.getByTestId("startup-skill-state-pdf-name-only").click();
  await expect(pdf).toHaveAttribute("data-state", "name-only");
  await expect(page.getByTestId("startup-skill-state-pdf-name-only")).toHaveAttribute("aria-checked", "true");

  // Exactly the two writes, and nothing else moved.
  expect(posts).toEqual([{ deny: "mcp__Claude_Browser", on: false }, { skill: "pdf", state: "name-only" }]);
  expect(settings()).toEqual({ deny: [...before.deny, "mcp__Claude_Browser"], skillOverrides: { ...before.skillOverrides, pdf: "name-only" } });

  await page.reload();
  await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 15_000 });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await page.getByTestId("system-nav-harness").click();
  await expect(browserRow).toHaveAttribute("data-on", "false");
  await expect(browserRow.getByTestId("startup-row-next")).toHaveText("spento, dalla prossima sessione");
  await page.getByTestId("startup-expand-skills").getByRole("button").click();
  await expect(pdf).toHaveAttribute("data-state", "name-only");
  await expect(page.getByTestId("startup-skill-state-pdf-name-only")).toHaveAttribute("aria-checked", "true");
  // The clip ends on the two rows that changed, not on the top of the page the reload went back to.
  // Each stop is also a screenshot: the evidence of the state, and the time the clip needs to record it.
  await browserRow.scrollIntoViewIfNeeded();
  await expect(browserRow).toBeInViewport();
  await page.screenshot({ path: info.outputPath("server-spento-dopo-ricarica.png") });
  await pdf.scrollIntoViewIfNeeded();
  await expect(pdf).toBeInViewport();
  await page.screenshot({ path: info.outputPath("skill-solo-nome-dopo-ricarica.png") });

  // A new session starts with the cut in place: the section opens on it, and the picker still has the one before.
  record(AFTER_CUT);
  await page.reload();
  await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 15_000 });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await page.getByTestId("system-nav-harness").click();
  const total = page.getByTestId("startup-total");
  await expect(page.getByTestId("startup")).toHaveAttribute("data-session", AFTER_CUT.session);
  await expect(total).toHaveText(AFTER_CUT.total.toLocaleString("it-IT"));
  await expect(page.locator('[data-testid="startup-row"][data-key="tools:Claude_Browser"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="startup-row"][data-key="deny:mcp__Claude_Browser"]')).toHaveAttribute("data-on", "false");
  await page.getByTestId("startup").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("totale-dopo-il-taglio.png") });

  await page.getByTestId("startup-pick").click();
  await page.getByRole("option").nth(1).click();
  await expect(page.getByTestId("startup")).toHaveAttribute("data-session", LATEST.session);
  await expect(total).toHaveText(TOTAL.toLocaleString("it-IT"));
  await page.getByTestId("startup").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: info.outputPath("totale-prima-del-taglio.png") });
  // The cut is worth exactly the server and the pdf body, and the section says so in two readings.
  expect(TOTAL - AFTER_CUT.total).toBe(8_020 + SKILLS[0][1] - PDF_NAME_ONLY);
  info.annotations.push({ type: "prima e dopo il taglio", description: `${TOTAL} → ${AFTER_CUT.total} token` });
  await keepClip(page, "STARTUP-02");
});

test("una scrittura rifiutata lo dice e non cambia niente (STARTUP-02)", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CTX-START-02" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const { settings } = await stage(page, { failSkill: "xlsx" });
  const before = settings();

  await page.getByTestId("startup-expand-skills").getByRole("button").click();
  await page.getByTestId("startup-skill-state-xlsx-name-only").click();
  const sheetSkill = page.locator('[data-testid="startup-skill"][data-skill="xlsx"]');
  await expect(sheetSkill.getByTestId("startup-error")).toContainText("JSON");
  await expect(sheetSkill).toHaveAttribute("data-state", "on");
  expect(settings()).toEqual(before);
});
