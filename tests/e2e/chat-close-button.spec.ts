/**
 * chat-close-button.spec.ts - the last row of a chat at rest: "Archive the
 * chat" when nothing holds it, or the one line that says what it waits for.
 *
 * The verdict is the server's (`shared/close-state.ts`) and reaches the page as
 * data. The cases: a final answer that says it can be closed shows the button
 * (the click archives, Undo restores), one that says nothing with nothing
 * pending shows the same archive in its secondary form; "non chiuderla: ..." and a question at the end show the wait // allow-italian: quoted agent phrase
 * instead; a card is named while it is open and, once done, gives way to the
 * button if the chat had declared it, to the secondary form if it had not, with
 * no reload; every button is 44 by 44 under a finger; and a wait another chat already
 * follows can be handed to it, archived and undone in one go, while a hand-off
 * that fails leaves the chat open and says so.
 *
 * @covers CHAT-CLOSE-02
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, fetchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { videoIfAllowed } from "./helpers/recording";
import { interceptWebSocket } from "./helpers/ws-helpers";
import type { CloseState } from "../../shared/close-state";
import IT from "../../client/src/lib/i18n-it";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

/** Ad-hoc board id, so the cards do not land in anybody else's column. */
const BOARD_ID = "chatclose-e2e001";

/** Real names, one per seeded chat: the shots read like a real column. None is contained in another. */
const CHAT_NAMES = [
  "Fatture di dicembre", "Pagina prezzi", "Invio promemoria", "Ricerca clienti", "Calendario turni",
  "Rinnovo dominio", "Modulo contatti", "Report vendite", "Guida introduttiva", "Listino fornitori",
  "Accesso ospiti", "Backup foto", "Newsletter gennaio", "Menu del telefono", "Esportazione dati", "Scheda prodotto",
];

interface Chat { id: string; name: string; sessionKey: string }

async function closeStates(request: APIRequestContext): Promise<Record<string, CloseState>> {
  const res = await request.get(`${E2E_BASE}/api/close-states`, { ignoreHTTPSErrors: true });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { states: Record<string, CloseState> }).states;
}

const isArchived = async (request: APIRequestContext, id: string) => !!(await fetchTopic(request, id))?.archived;

test.describe("Archivia la chat dal messaggio finale", () => {
  const topics: string[] = [];
  test.beforeEach(() => {
    test.info().annotations.push({ type: "spec", description: "CHAT-CLOSE-02" });
  });
  test.afterAll(async ({ request }) => {
    for (const id of topics) await deleteTopic(request, id).catch(() => {});
  });

  /** A chat whose last word is `final`. */
  async function seedChat(request: APIRequestContext, final: string): Promise<Chat> {
    const name = CHAT_NAMES[topics.length % CHAT_NAMES.length]!;
    const topic = await createTopic(request, name);
    topics.push(topic.id);
    const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const { topics: all } = (await res.json()) as { topics: Record<string, { sessionKey: string }> };
    const { sessionKey } = all[topic.id];
    await seedMessage(request, { sessionKey, role: "assistant", content: final });
    return { id: topic.id, name, sessionKey };
  }

  async function openChat(page: Page, chat: Chat, final: string, others: Chat[] = []) {
    await resetPaneStore(page.request, [chat, ...others].map((c) => c.id));
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(chat.name));
    await expect(page.getByText(final.split("\n")[0]).first()).toBeVisible({ timeout: 15_000 });
  }

  async function seeded(page: Page, request: APIRequestContext, final: string): Promise<Chat> {
    const chat = await seedChat(request, final);
    await openChat(page, chat, final);
    return chat;
  }

  /** A card opened by `chat`, with the stamp the agent's `create_task` leaves, or by nobody. */
  async function openCard(request: APIRequestContext, chat: Chat | null, title: string): Promise<string> {
    const res = await request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, { data: { text: title, status: "todo", ...(chat && { originTopicId: chat.id }) } });
    expect(res.ok(), "the board API refused to open the card").toBe(true);
    return ((await res.json()) as { id: string }).id;
  }

  const button = (page: Page) => page.getByTestId("chat-standing-archive").filter({ visible: true });
  // Chats in the other tabs stay mounted, hidden: only the one on screen counts.
  const waitingRow = (page: Page) => page.locator('[data-testid="chat-work-row"]:is([data-standing="onItsOwn"], [data-standing="needsYou"], [data-standing="stopped"])').filter({ visible: true });

  /** Nothing to say: the place of the row, with nothing drawn in it. */
  const noRow = (page: Page) => page.locator('[data-testid="chat-work-place"]:not(:has([data-testid="chat-work-row"]))').filter({ visible: true });

  const sidebarRow = (page: Page, chat: Chat) =>
    page.locator('[aria-label="Topics sidebar"]').getByRole("treeitem", { name: new RegExp(chat.name) });

  /** The shots cross the phone breakpoint, which leaves the column folded (off screen, still "visible"). */
  async function showSidebar(page: Page, chat: Chat) {
    await page.getByTestId("sidebar-reopen").filter({ visible: true }).click();
    await expect(sidebarRow(page, chat)).toBeInViewport();
  }

  async function archiveAndUndo(page: Page, request: APIRequestContext, chat: Chat, control: ReturnType<Page["getByTestId"]>) {
    await showSidebar(page, chat);
    await control.click();
    await expect(page.getByTestId("toast-action")).toBeVisible();
    await expect(sidebarRow(page, chat)).toHaveCount(0);
    await expect.poll(() => isArchived(request, chat.id)).toBe(true);
    await page.getByTestId("toast-action").click();
    await expect.poll(() => isArchived(request, chat.id)).toBe(false);
    await expect(sidebarRow(page, chat)).toBeInViewport();
  }

  async function declareWaitOnCard(request: APIRequestContext, chat: Chat, cardId: string) {
    const declared = await request.put(`${E2E_BASE}/api/sessions/${encodeURIComponent(chat.sessionKey)}/close-state`, {
      data: { state: "waiting", reason: "the release card", waits: [{ kind: "card", task_id: cardId }] },
    });
    expect(declared.ok(), "the server refused the declaration").toBe(true);
  }

  /** Marks the card done and proves that what follows arrives over the socket: a reload would clear the mark. */
  async function finishCardLive(page: Page, request: APIRequestContext, cardId: string, shown: ReturnType<Page["getByTestId"]>) {
    await page.evaluate(() => { (window as unknown as { __sameLoad?: boolean }).__sameLoad = true; });
    const done = await request.patch(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks/${cardId}`, { data: { status: "done" } });
    expect(done.ok()).toBe(true);
    await expect(shown).toBeVisible({ timeout: 15_000 });
    await expect(waitingRow(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __sameLoad?: boolean }).__sameLoad)).toBe(true);
  }

  async function shoot(page: Page, name: string, shown: ReturnType<Page["getByTestId"]>) {
    // 1440 goes last: the steps after the shots expect the desktop layout.
    for (const width of [375, 768, 3440, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      // Crossing the phone breakpoint remounts the transcript behind its skeleton.
      await expect(page.getByTestId("chat-skeleton").filter({ visible: true })).toHaveCount(0);
      await expect(shown).toBeInViewport();
      // Off the message: its action bar opens under the pointer and covers the day divider.
      await page.mouse.move(width / 2, 500);
      await expect(page.getByTestId("msg-action-delete").filter({ visible: true }).first().locator("..")).toHaveCSS("opacity", "0");
      await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`) });
    }
  }

  test("«Puoi chiuderla.» mostra il tasto, il click archivia e l'annulla ripristina", async ({ page, request }) => {
    const chat = await seeded(page, request, "Fatto. Puoi chiuderla.");
    await expect(button(page)).toBeVisible();
    await shoot(page, "close-button", button(page));
    await archiveAndUndo(page, request, chat, button(page));
  });

  test("una chat archiviata dal server con la sua tab aperta si ritrova in cronologia", async ({ page, request }) => {
    const gone = await seedChat(request, "Consegnato.");
    const kept = await seedChat(request, "Ancora qui.");
    await openChat(page, kept, "Ancora qui.", [gone]);
    const res = await request.delete(`${E2E_BASE}/api/topics/${gone.id}`, { data: { archived: true }, ignoreHTTPSErrors: true });
    expect(res.ok()).toBe(true);
    await expect.poll(() => isArchived(request, gone.id)).toBe(true);
    const palette = page.getByTestId("command-palette");
    await expect(async () => {
      await page.keyboard.press("Meta+k");
      await expect(palette).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await palette.getByTestId("browser-new-tab-input").fill("cronologia");
    await palette.locator('[data-testid="new-tab-row"][data-kind="history-all"]').click();
    await expect(palette.getByRole("option", { name: new RegExp(gone.name) })).toBeVisible();
  });

  test("«Non chiuderla: aspetta X» mostra cosa aspetta e non il tasto", async ({ page, request }) => {
    await seeded(page, request, "Non chiuderla: aspetta la CI.");
    await expect(waitingRow(page)).toBeVisible();
    await expect(waitingRow(page)).toContainText("la CI");
    // The row already starts with the verb, the reason must not say it again.
    await expect(waitingRow(page)).not.toContainText(/aspetta:\s*aspetta/i);
    await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);
  });

  test("«Puoi chiuderla» con una domanda in fondo aspetta una risposta e non mostra il tasto", async ({ page, request }) => {
    await seeded(page, request, "Puoi chiuderla.\n\nApro la card?");
    await expect(waitingRow(page)).toContainText("Aspetta la tua risposta");
    await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);
  });

  test("una chat ferma che non dice niente e non aspetta niente non ha una riga, e si archivia dal suo menu", async ({ page, request }) => {
    const chat = await seeded(page, request, "Fatto, tutto verde.");
    // The server has a verdict for it, `undeclared`: that is no news, so nothing is drawn (28/12).
    await expect.poll(async () => Object.values(await closeStates(request)).some((v) => v.phase === "undeclared")).toBe(true);
    await expect(noRow(page)).toHaveCount(1);
    await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);
    await expect(waitingRow(page)).toHaveCount(0);
    // Archiving it is the person's call, and its place is the chat's own menu, which asks first.
    expect(await isArchived(request, chat.id)).toBe(false);
    await sidebarRow(page, chat).click({ button: "right" });
    await page.getByRole("menuitem", { name: IT["ctx.archive.confirm"], exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: IT["ctx.archive.confirm"] }).click();
    await expect.poll(() => isArchived(request, chat.id)).toBe(true);
  });

  test("la card aperta dalla chat è nominata finché è aperta, poi la riga se ne va", async ({ page, request }) => {
    const final = "Card aperta, la segue un agente.";
    const chat = await seedChat(request, final);
    const title = `Sistemare il footer ${chat.name}`;
    const cardId = await openCard(request, chat, title);
    await openChat(page, chat, final);

    await expect(waitingRow(page)).toContainText(`Aspetta: ${title}`);
    await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);
    // One wait, one line, which names the card once.
    expect((await waitingRow(page).innerText()).split(title).length - 1).toBe(1);
    await shoot(page, "close-waiting", waitingRow(page));

    await finishCardLive(page, request, cardId, noRow(page));
    await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);
  });

  // The chat said it waited for a card it had left behind: the card goes on, on the board, without it.
  test("la card lasciata alla board non tiene la riga «Aspetta», anche se è ancora aperta", async ({ page, request }) => {
    const final = "Il controllo del video è sulla sua card.";
    const chat = await seedChat(request, final);
    const title = "Controllo del video di presentazione";
    const cardId = await openCard(request, chat, title);
    const ws = await interceptWebSocket(page);
    await openChat(page, chat, final);
    await expect(waitingRow(page)).toContainText(`Aspetta: ${title}`);
    await shoot(page, "handed-before", waitingRow(page));
    // The column says the same (LAYOUT-51): its hourglass goes with the line.
    const sign = sidebarRow(page, chat).locator('.state-sign[data-state="waiting"]');
    await expect(sign).toBeVisible();

    // The verdict the server gives once the chat said it can be closed and the person wrote after it (`whose_turn_tests.rs`).
    ws.send({ type: "close-state:updated", topicId: chat.id, state: { phase: "undeclared", waits: [], handoff: null, handedCards: [cardId] } } as never);
    await expect(waitingRow(page)).toHaveCount(0);
    await expect(noRow(page)).toHaveCount(1);
    await expect(sign).toHaveCount(0);
    // On the phone a field with the caret in it stands on two rows (CHAT-FIELD-03): the two shots differ by the line alone.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await shoot(page, "handed-after", page.getByText(final).first());
    await expect(page.getByText(`Aspetta: ${title}`)).toHaveCount(0);
  });

  test("finita ma trattenuta da una card lasciata alla board senza barra: la riga la nomina accanto al tasto", async ({ page, request }) => {
    const final = "Il resto sta sulla sua card.";
    const chat = await seedChat(request, final);
    const title = `Rifinire il listino ${chat.name}`;
    await openCard(request, chat, title);
    const declared = await request.put(`${E2E_BASE}/api/sessions/${encodeURIComponent(chat.sessionKey)}/close-state`, { data: { state: "closable", reason: "the rest is on its card" } });
    expect(declared.ok(), "the server refused the declaration").toBe(true);
    await openChat(page, chat, final);

    const row = page.locator('[data-testid="chat-work-row"][data-standing="finished"]').filter({ visible: true });
    await expect(row).toContainText(`Finita, resta aperta per: ${title}`);
    await expect(button(page)).toBeVisible();
    await shoot(page, "close-kept", button(page));
  });

  test("l'attesa dichiarata su una card finisce con la card e compare il tasto senza ricaricare", async ({ page, request }) => {
    const final = "La card è partita.";
    const chat = await seedChat(request, final);
    const title = `Rilascio ${chat.name}`;
    const cardId = await openCard(request, null, title);
    await declareWaitOnCard(request, chat, cardId);
    await openChat(page, chat, final);
    await expect(waitingRow(page)).toContainText(`Aspetta: ${title}`);

    await finishCardLive(page, request, cardId, button(page));
    await shoot(page, "close-settled", button(page));
  });

  test("un lavoro programmato che torna nella chat è nominato, e il tasto compare quando smette di tornarci, lo spegnimento la archivia", async ({ page, request }) => {
    const final = "Puoi chiuderla.";
    const chat = await seedChat(request, final);
    const name = "Controllo del mattino";
    const action = { kind: "agent", prompt: "Check.", chatMode: "keep" };
    // The person changes the job from the app: without their mark a new action switches it off (PERSON-SIG-16).
    const headers = { "X-Topics-Action-Origin": "interface" };
    const created = await request.post(`${E2E_BASE}/api/scheduled-jobs`, {
      headers,
      data: { name, schedule: { kind: "cron", expr: "0 8 1 1 *", tz: "UTC" }, action },
    });
    expect(created.ok(), "the server refused the job").toBe(true);
    const jobId = ((await created.json()) as { id: string }).id;
    const patch = async (data: Record<string, unknown>) =>
      expect((await request.patch(`${E2E_BASE}/api/scheduled-jobs/${jobId}`, { headers, data })).ok()).toBe(true);
    try {
      // Written on the bench database: only a person's signature may switch a job on, and a real past
      // round (the link to the chat) would start an agent turn.
      const at = new Date().toISOString();
      execFileSync("sqlite3", [join(E2E_DATA_DIR, "topics.db"), ".timeout 5000",
        `UPDATE scheduled_jobs SET enabled = 1, next_run_at = '2099-01-01T08:00:00.000Z' WHERE id = '${jobId}';
         INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, process_ref, created_at)
           VALUES ('run-${jobId}', '${jobId}', 'e2e', '${at}', 'ok', '${chat.sessionKey}', '${at}');`]);
      await patch({ name }); // any change through the API makes the server read the jobs again
      await openChat(page, chat, final);

      await expect(waitingRow(page)).toContainText(`Aspetta: ${name}`);
      await expect(page.getByTestId("chat-standing-archive")).toHaveCount(0);

      // A fresh chat for each round: the job stays on and no longer comes back here.
      await patch({ action: { ...action, chatMode: "fresh" } });
      await expect(button(page)).toBeVisible();
      await expect(waitingRow(page)).toHaveCount(0);

      // Turning the job off instead archives its last chat by itself (scheduled jobs, R20): no button to press.
      await patch({ enabled: false });
      await expect.poll(() => isArchived(request, chat.id)).toBe(true);
    } finally {
      await request.delete(`${E2E_BASE}/api/scheduled-jobs/${jobId}`, { headers });
    }
  });

  /** A chat that declares it waits for a card another open chat opened and follows. */
  async function followedElsewhere(page: Page, request: APIRequestContext) {
    const final = "La card la segue l'altra chat.";
    const follower = await seedChat(request, "Seguo io la card.");
    const cardId = await openCard(request, follower, `Rilascio ${follower.name}`);
    const chat = await seedChat(request, final);
    await declareWaitOnCard(request, chat, cardId);
    await openChat(page, chat, final, [follower]);
    const handoff = page.getByTestId("chat-standing-handoff").filter({ visible: true });
    await expect(handoff).toHaveText(`Passa a «${follower.name}» e archivia`);
    return { chat, follower, cardId, handoff };
  }

  test("l'attesa seguita da un'altra chat le passa, la chat si archivia e l'annulla riporta entrambe", async ({ page, request }) => {
    const { chat, follower, cardId, handoff } = await followedElsewhere(page, request);
    await shoot(page, "close-handoff", handoff);
    await showSidebar(page, chat);
    await handoff.click();

    await expect(page.getByTestId("toast").filter({ hasText: `Attesa passata a «${follower.name}», chat archiviata` })).toBeVisible();
    await expect.poll(() => isArchived(request, chat.id)).toBe(true);
    await expect(sidebarRow(page, chat)).toHaveCount(0);
    const handed = await closeStates(request);
    expect(handed[chat.id]).toBeUndefined();
    expect(handed[follower.id].waits.map((w) => w.taskId)).toContain(cardId);

    await page.getByTestId("toast-action").click();
    await expect.poll(() => isArchived(request, chat.id)).toBe(false);
    await expect(sidebarRow(page, chat)).toBeInViewport();
    await expect.poll(async () => {
      const back = (await closeStates(request))[chat.id];
      return { waits: back?.waits.map((w) => w.taskId), handoff: back?.handoff?.topicId };
    }).toEqual({ waits: [cardId], handoff: follower.id });
  });

  test("se il passaggio fallisce la chat resta aperta e l'errore si vede", async ({ page, request }) => {
    const { chat, follower, handoff } = await followedElsewhere(page, request);
    await page.route("**/api/topics/*/close-handoff", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "hand-off failed", code: "handoff_failed" }) }));
    await handoff.click();

    await expect(page.getByTestId("toast").filter({ hasText: `Attesa non passata a «${follower.name}»: la chat resta aperta` })).toBeVisible();
    await expect(waitingRow(page)).toBeVisible();
    expect(await isArchived(request, chat.id)).toBe(false);
  });

  test.describe("sotto un dito", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });

    test("i tasti sono almeno 44x44 e il campo non si sposta da uno stato all'altro", async ({ page, request }) => {
      const said = await seedChat(request, "Fatto. Puoi chiuderla.");
      const silent = await seedChat(request, "Fatto, tutto verde.");
      const follower = await seedChat(request, "Seguo io la card.");
      const handed = await seedChat(request, "La card la segue l'altra chat.");
      const cardId = await openCard(request, follower, `Rilascio ${follower.name}`);
      await declareWaitOnCard(request, handed, cardId);
      await resetPaneStore(request, [said, silent, follower, handed].map((c) => c.id));

      await page.goto(E2E_BASE);
      const heights: number[] = [];
      for (const [chat, standing] of [[said, "finished"], [silent, null], [handed, "onItsOwn"]] as const) {
        // The list covers the chat: open each one from its row, as a finger does.
        await sidebarRow(page, chat).tap();
        await expect(sidebarRow(page, chat)).not.toBeInViewport();
        const row = standing ? page.locator(`[data-testid="chat-work-row"][data-standing="${standing}"]`).filter({ visible: true }) : noRow(page);
        await expect(row).toBeInViewport({ timeout: 15_000 });
        expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches), "a finger").toBe(true);
        if (standing) expect((await row.boundingBox())!.height, "the row under a finger").toBe(44);
        heights.push(Math.round((await page.getByTestId("composer-card").filter({ visible: true }).boundingBox())!.y));
        if (!standing) { await page.getByTestId("sidebar-reopen").filter({ visible: true }).tap(); continue; }
        const key = row.getByTestId(/^chat-standing-(archive|handoff)$/);
        // Nothing lies over it: a trial tap does everything but press.
        await key.tap({ trial: true });
        const box = (await key.boundingBox())!;
        const size = `${standing} ${Math.round(box.width)}x${Math.round(box.height)}`;
        test.info().annotations.push({ type: "touch", description: size });
        console.log(`touch ${size}`);
        expect(box.width, size).toBeGreaterThanOrEqual(44);
        expect(box.height, size).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width, "the button stays on screen").toBeLessThanOrEqual(375);
        await page.screenshot({ path: test.info().outputPath(`touch-${standing}.png`) });
        await page.getByTestId("sidebar-reopen").filter({ visible: true }).tap();
      }
      // What must not jump from one state to the next is the field under the row.
      expect(new Set(heights).size, `field tops ${heights.join(", ")}`).toBe(1);
    });
  });
});
