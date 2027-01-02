/**
 * A FULL BELL MADE SHORT, on screen: the kinds of things a long-used install holds at once (cards of every class, two
 * of them outside Review's own question, notes of the hub that are new, old, said twice or about a card already
 * there). Five rows on top, at most four closed groups, «Other» closed, the cards counted once and by the board's
 * number, no path and no server English anywhere. At 390, 834 and 1440, light and dark.
 *
 * The hub is a fake (helpers/fake-hub.ts); the names are placeholders.
 *
 * @covers HUBBR-06, ATTN-16
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { startFakeHub, type FakeHub, type FakeHubItem } from "./helpers/fake-hub";
import { openOther } from "./helpers/bell-panel";
import { inboxBell } from "./helpers/phone-home-tools";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const DAY = 86_400_000;
const BOARD = boardIdFor(`${canonicalTmpRoot()}/e2e-bell-short-${Date.now().toString(36)}/acme-web`);
const note = (id: string, title: string, ageDays: number): FakeHubItem => ({ id: `short-${id}`, tipo: "decisione", title, at: Date.now() - ageDays * DAY });

const ASKS: [askClass: string, ask: string][] = [
  ["money", "Rinnovo la licenza delle fatture per lo studio?"],
  ["people", "Scrivo ad Ada per la ricevuta?"],
  ["public", "Pubblico oggi la pagina nuova?"],
  ["irreversible", "Cancello le copie vecchie in /srv/dati/copie-vecchie?"],
  ["irreversible", "Sposto l'archivio vecchio sull'altro disco?"],
  ["visual", "Il logo piccolo va bene?"],
  ["visual", "I colori del tema scuro vanno bene?"],
  ["decision", "Unisco adesso i due rami?"],
];
/** A question with no class is the person's all the same: the board and the bell count it. */
const BARE: [askClass: string | null, ask: string | null][] = [[null, "Quale memoria svuoto per prima?"]];
/** What neither the board nor the bell counts, and the bell lists under «Other»: whoever runs the board sorts them. */
const SORTED: [askClass: string | null, ask: string | null][] = [[null, null], [null, null]];
const NOTES = [
  note("same", "Fatture: problema col rinnovo della licenza dello studio", 1),
  note("twice-a", "Mando i trenta ordini al cliente?", 1),
  note("twice-b", "Mando i trenta ordini al cliente", 2),
  ...Array.from({ length: 12 }, (_, n) => note(`old-${n}`, `Vecchia questione numero ${n}`, 30)),
];

let hub: FakeHub | null = null;
const cards: string[] = [];
const panel = (page: Page) => page.getByTestId("inbox-panel");

test.beforeAll(async ({ request }) => {
  hub = await startFakeHub(NOTES);
  // The fake's proxy has an expired login of its own, which counts: not a matter of this scene.
  hub.activity = [];
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { items?: unknown[] } }>;
    return snap.attesa?.data?.items?.length ?? 0;
  }, { timeout: 30_000 }).toBeGreaterThan(10);
  await ensureBoardProject(request, BOARD);
  for (const [humanAskClass, humanAsk] of [...ASKS, ...BARE, ...SORTED]) {
    const made = await request.post(`${E2E_BASE}/api/boards/${BOARD}/tasks`, { data: { text: humanAsk ? `Card ${humanAsk.split(" ").slice(1, 3).join(" ")}` : `Card finita ${cards.length}`, status: "todo" } });
    expect(made.ok(), await made.text()).toBe(true);
    const { id } = (await made.json()) as { id: string };
    cards.push(id);
    const asks = await request.patch(`${E2E_BASE}/api/boards/${BOARD}/tasks/${id}`, { data: { status: "review", ...(humanAsk ? { human_ask: humanAsk } : {}), ...(humanAskClass ? { human_ask_class: humanAskClass } : {}) } });
    expect(asks.ok(), await asks.text()).toBe(true);
  }
  await resetPaneStore(request, []);
});
test.afterAll(async ({ request }) => {
  for (const id of cards) await deleteTask(request, BOARD, id).catch(() => {});
  await hub?.close();
});

for (const [width, height] of [[390, 844], [834, 1112], [1440, 900]] as const) {
  for (const scheme of ["dark", "light"] as const) {
    test(`five on top, four groups, one number, at ${width} ${scheme}`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({ baseURL: E2E_BASE, viewport: { width, height }, hasTouch: width < 1000, isMobile: width < 500, locale: "it-IT", colorScheme: scheme });
      const page = await context.newPage();
      try {
        await page.goto("/");
        await (await inboxBell(page)).click();
        const now = panel(page).getByTestId("inbox-panel-now");
        // Nine cards and two notes: the twin says it once, the one that sounds like the licence card counts apart. And the
        // automation of the hub that failed, in sight under the five (AUTO-05).
        await expect(panel(page).getByTestId("inbox-now-count")).toHaveText("12", { timeout: 30_000 });
        await expect(panel(page).getByTestId("bell-failed")).toHaveAttribute("data-count", "1");
        const top = panel(page).getByTestId("inbox-waiting").locator("li");
        await expect(top).toHaveCount(5);
        for (const [i, [, ask]] of ASKS.slice(0, 3).entries()) await expect(top.nth(i)).toContainText(ask);
        const groups = panel(page).getByTestId("bell-then").locator("[data-bell-group]");
        expect(await groups.evaluateAll((els) => els.map((e) => [(e as HTMLElement).dataset.bellGroup, (e as HTMLElement).dataset.count]))).toEqual([["visual", "2"], ["decisions", "3"]]);
        // The board counts the same nine cards: the two that ask nothing are listed, not lost.
        if (width >= 1000) await expect(page.getByTestId("board-count-review")).toHaveAttribute("data-notification-count", "9");
        await expect(panel(page).getByTestId("inbox-now-count")).toHaveAttribute("title", "11 cose a cui puoi rispondere solo tu · Un’automazione non riuscita");
        await expect(panel(page).getByTestId("bell-other-toggle")).toHaveAttribute("aria-expanded", "false");
        await expect(panel(page).getByTestId("bell-stale")).toHaveCount(0);
        // The question is read, not guessed: no title of the top is cut.
        const cut = await top.locator("span.block").evaluateAll((els) => els.filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent));
        expect(cut).toEqual([]);
        await page.screenshot({ path: testInfo.outputPath(`bell-short-${width}-${scheme}.png`) });
        // Where it comes from is one line on every width: the mark and the age sit beside the name.
        const lines = await top.evaluateAll((els) => els.map((li) => new Set([...li.querySelectorAll('[data-testid="bell-reason"], [data-testid="bell-card-name"], [data-testid="bell-card-age"]')].map((e) => Math.round((e.getBoundingClientRect().top + e.getBoundingClientRect().bottom) / 6))).size));
        expect(Math.max(...lines)).toBe(1);
        await expect(now).not.toContainText("/srv/");
        await expect(now).toContainText("Cancello le copie vecchie in «copie-vecchie»?");
        // Every row of the top has its menu in sight, and the menu says how to close the matter.
        await expect(top.getByTestId("bell-row-more")).toHaveCount(5);
        await top.first().getByTestId("bell-row-more").click();
        await expect(page.getByTestId("bell-row-menu").getByText("Non serve più")).toBeVisible();
        // Escape is the menu's: the bell under it stays.
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("bell-row-menu")).toHaveCount(0);
        await expect(panel(page)).toBeVisible();
        await openOther(page, "sorted");
        await expect(panel(page).getByTestId("bell-group-similar")).toHaveAttribute("data-count", "1");
        await expect(panel(page).getByTestId("bell-group-sorted")).toHaveAttribute("data-count", "2");
        await expect(panel(page).getByTestId("bell-group-stale")).toHaveAttribute("data-count", "12");
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      } finally { await context.close(); }
    });
  }
}

test("«not needed any more» closes a note for good, «later» puts it away until the morning, and a card is archived once confirmed", async ({ browser, request }, testInfo) => {
  // The server remembers what was put away until tomorrow: each engine has its own two notes.
  const [later, drop] = [`later-${testInfo.project.name}`, `drop-${testInfo.project.name}`];
  const context = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 1440, height: 900 }, locale: "it-IT", colorScheme: "dark" });
  const page = await context.newPage();
  const pick = async (text: string, label: string) => {
    const row = panel(page).locator("li").filter({ hasText: text });
    await row.getByTestId("bell-row-more").click();
    await page.getByTestId("bell-row-menu").getByText(label).click();
    return row;
  };
  hub!.items.push(note(later, "Chiamo il fornitore?", 1), note(drop, "Tengo il vecchio dominio?", 1));
  try {
    await page.goto("/");
    await (await inboxBell(page)).click();
    await expect(panel(page).getByTestId("inbox-now-count")).toHaveText("14", { timeout: 40_000 });
    await panel(page).getByTestId("bell-group-decisions").getByTestId("bell-fold").click();
    await expect(await pick("Tengo il vecchio dominio?", "Non serve più")).toHaveCount(0);
    await expect(await pick("Chiamo il fornitore?", "Più tardi")).toHaveCount(0);
    await expect(panel(page).getByTestId("inbox-now-count")).toHaveText("12", { timeout: 20_000 });
    const closes = hub!.posts.map((p) => p as { ref?: string; until?: number }).filter((b) => b.ref?.startsWith("short-"));
    expect(closes.find((b) => b.ref === `short-${drop}`)?.until).toBeUndefined();
    const until = new Date(closes.find((b) => b.ref === `short-${later}`)!.until!);
    expect(until.getTime()).toBeGreaterThan(Date.now());

    // A card: said before it leaves, and it leaves the board with its question.
    await pick("Pubblico oggi la pagina nuova?", "Non serve più");
    await page.getByRole("button", { name: "Archivia la card" }).click();
    await expect.poll(async () => (await request.get(`${E2E_BASE}/api/boards/${BOARD}/tasks/${cards[2]}`)).json().then((b) => Boolean((b.task ?? b).archived))).toBe(true);
    await expect(page.getByTestId("inbox-count")).toHaveAttribute("data-notification-count", "11", { timeout: 20_000 });
  } finally { await context.close(); }
});
