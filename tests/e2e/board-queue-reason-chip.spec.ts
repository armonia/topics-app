/**
 * board-queue-reason-chip.spec.ts — «in coda» non dice perché.
 *
 * Il caso che rompeva: quattro card ferme nella stessa colonna per quattro
 * motivi diversi — aspetta uno slot, aspetta un'altra card, è rinviata a
 * un'ora, ha finito i tentativi — mostravano tutte la stessa parola, «in
 * coda». Chi guardava non sapeva se aspettare, decidere qualcosa, o se quella
 * card non sarebbe partita mai.
 *
 * Qui le quattro stanno affiancate e dicono cose diverse. Ed è anche la prova
 * della barra n.3: «aspetta uno slot» (tono `queued`, la fila scorre) e «non
 * partirà finché non decidi tu» (tono `stalled`) si distinguono senza leggere,
 * dal colore.
 *
 * And the macOS memory gate's reason on a waiting card (KANBAN-MAC-PRESSURE-01):
 * the swap sentence of `mac-memory-pressure-gate.ts`, photographed at 390 and
 * at 1440.
 *
 * Due stati che le API pubbliche non sanno costruire — la finestra d'attesa e
 * il budget dei tentativi esaurito — arrivano dal verbo di setup della suite
 * (`POST /api/test/tasks/:id/dispatch-gate`), che passa dal servizio vero.
 *
 * @covers KANBAN-07
 * @covers KANBAN-MAC-PRESSURE-01
 */
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane, deleteTask } from "./helpers/api-fixtures";
import { beat, didascalia } from "./helpers/evidence";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { removeTmpDir } from "./helpers/file-project";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const BASE = E2E_BASE;
/**
 * THE REAL PATH, not `/tmp`: the server stores a topic's `projectPath` canonical
 * (`canonicalProjectPath`, realpath) and the board id is a hash of that STRING.
 * On macOS `/tmp` is a symlink to `/private/tmp`, so a spec hashing the
 * symlinked name creates its tasks on one board and the client opens another:
 * the card is never in the DOM. On Linux (CI) the two are the same string.
 */
const PROJECT_PATH = `${realpathSync("/tmp")}/e2e-coda-${Date.now()}`;

const PROJECT_ID = boardIdForPath(PROJECT_PATH);

const BLOCCANTE = "Migrare le foto sul nuovo bucket";
const AT_WORK = "Riscrivere la home del catalogo";
const FRONT_1 = "Sistemare il carrello su mobile";
const FRONT_2 = "Tradurre le email transazionali";
const IN_CODA = "Rifare la scheda prodotto";
const BLOCCATA = "Pubblicare la scheda nuova";
const RINVIATA = "Ricontrollare i permessi del bucket";
const EXHAUSTED = "Riscrivere l'import dei listini";

let projectTopicId: string | null = null;
let initialCap: { maxAgents: number; maxAgentsAuto: boolean } | null = null;
const createdTasks: string[] = [];

async function createTask(request: any, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await request.post(`${BASE}/api/boards/${PROJECT_ID}/tasks`, { data: body });
  expect(res.ok()).toBe(true);
  const task = (await res.json()) as { id: string };
  createdTasks.push(`${PROJECT_ID}:${task.id}`);
  return task;
}

/** Il verbo di setup: porta una card in uno dei modi in cui il dispatcher la tiene ferma. */
async function dispatchGate(request: any, taskId: string, body: Record<string, unknown>): Promise<void> {
  const res = await request.post(`${BASE}/api/test/tasks/${taskId}/dispatch-gate`, { data: body });
  expect(res.ok(), await res.text()).toBe(true);
}

async function setAutoDispatch(request: any, on: boolean): Promise<void> {
  const res = await request.patch(`${BASE}/api/boards/${PROJECT_ID}/settings`, { data: { autoDispatch: on } });
  expect(res.ok()).toBe(true);
}

/**
 * Il tetto degli agenti, machine-wide. Portarlo a 1 e tenerne uno occupato è
 * ciò che rende «aspetta uno slot» una scena VERA e non una posa: con
 * l'interruttore acceso e un posto solo già preso, il dispatcher non può
 * reclamare — quindi le card in coda restano in coda perché è la verità, non
 * perché il test è veloce.
 */
async function setGlobalCap(request: any, max: number): Promise<void> {
  const res = await request.patch(`${BASE}/api/all-boards/settings`, {
    data: { maxAgents: max, maxAgentsAuto: false },
  });
  expect(res.ok(), await res.text()).toBe(true);
}

/** Un agente al lavoro, come lo lascia il dispatcher: occupa lo slot. */
async function bindTopic(request: any, taskId: string, topicId: string, dispatchState: string): Promise<void> {
  const res = await request.post(`${BASE}/api/test/tasks/${taskId}/bind-topic`, { data: { topicId, dispatchState } });
  expect(res.ok(), await res.text()).toBe(true);
}

// A card queued behind another waits, so Todo folds it under the waiting group: open it.
async function openWaitingGroup(page: Page) {
  const toggle = page.getByTestId("kanban-todo-waiting-toggle");
  await expect(toggle).toBeVisible({ timeout: 10000 });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0) {
    const expanded = await projectsSection.getAttribute("aria-expanded");
    if (expanded === "false") await projectsSection.click();
  }
  const btn = projectRow(page, /e2e-coda/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });

  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

/**
 * A macOS memory reading for the admission gate (`POST /api/test/mac-memory-pressure`).
 * Only the reading is staged: the verdict and its sentence are the real ones,
 * and the verb answers with that sentence so the spec asserts the text the
 * product composed instead of a copy of it.
 */
async function stageMacReading(request: any, reading: Record<string, number> | null): Promise<string | null> {
  const res = await request.post(`${BASE}/api/test/mac-memory-pressure`, { data: { reading } });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { reason?: string | null }).reason ?? null;
}

const chipOf = (page: Page, taskId: string) =>
  page.locator(`[data-task-card="${taskId}"]`).getByTestId("queue-reason-chip");

test.describe("Il chip della coda porta la sua ragione", () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-coda" }, null, 2));
    const topic = await createTopic(request, "E2E-Coda", { projectPath: PROJECT_PATH });
    projectTopicId = topic.id;
    const res = await request.get(`${BASE}/api/all-boards/settings`);
    initialCap = (await res.json()) as { maxAgents: number; maxAgentsAuto: boolean };
  });

  test.afterAll(async ({ request }) => {
    // The staged macOS reading is process-wide too: hand the probe back.
    await stageMacReading(request, null).catch(() => {});
    await request.patch(`${BASE}/api/boards/${PROJECT_ID}/settings`, { data: { dispatchOverflow: true } }).catch(() => {});
    // Interruttore e tetto tornano com'erano: sono GLOBALI, e lasciarli mossi
    // cambierebbe il mondo sotto le spec che girano dopo (`board.spec.ts`
    // asserisce «the test env starts manual»).
    await setAutoDispatch(request, false).catch(() => {});
    if (initialCap) {
      await request.patch(`${BASE}/api/all-boards/settings`, {
        data: { maxAgents: initialCap.maxAgents, maxAgentsAuto: initialCap.maxAgentsAuto },
      }).catch(() => {});
    }
    for (const key of [...createdTasks].reverse()) {
      const [pid, tid] = key.split(":");
      await deleteTask(request, pid, tid);
    }
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    // These tests are not about folding: keep blocked and snoozed cards in their column.
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test("quattro card ferme nella stessa colonna, quattro ragioni diverse", async ({ page, request }) => {
    // Il bloccante resta aperto: è il motivo della card che lo aspetta.
    const bloccante = await createTask(request, { text: BLOCCANTE, status: "in_progress" });
    // L'agente che occuperà l'unico slot, più avanti nel test.
    const alLavoro = await createTask(request, { text: AT_WORK, status: "in_progress" });

    // Due card idonee DAVANTI, per priorità: il «2 davanti» dev'essere un fatto
    // dell'ordine di coda, non del millisecondo in cui sono nate.
    await createTask(request, { text: FRONT_1, status: "todo", priority: 4 });
    await createTask(request, { text: FRONT_2, status: "todo", priority: 3 });

    const inCoda = await createTask(request, { text: IN_CODA, status: "todo" });
    const bloccata = await createTask(request, { text: BLOCCATA, status: "todo", blockedByTaskId: bloccante.id });
    const rinviata = await createTask(request, { text: RINVIATA, status: "todo" });
    const esaurita = await createTask(request, { text: EXHAUSTED, status: "todo" });

    // Gli stati che nessuna API pubblica costruisce.
    await dispatchGate(request, rinviata.id, { deferMinutes: 45, deferReason: "aspetto l'esito della UAT su CI" });
    await dispatchGate(request, esaurita.id, { attempts: 9 });

    await page.goto("/");
    await openProjectBoard(page);
    await openWaitingGroup(page);
    await expect(page.locator(`[data-task-card="${inCoda.id}"]`)).toBeVisible({ timeout: 10000 });

    // A interruttore SPENTO ogni card conserva la sua ragione: lo spegnimento è
    // una proprietà della board e sostituisce solo la risposta «in coda».
    await expect(chipOf(page, inCoda.id)).toHaveAttribute("data-kind", "dispatch_off", { timeout: 10000 });
    await expect(chipOf(page, bloccata.id)).toHaveAttribute("data-kind", "blocked");
    await expect(chipOf(page, rinviata.id)).toHaveAttribute("data-kind", "deferred");
    await expect(chipOf(page, esaurita.id)).toHaveAttribute("data-kind", "attempts");
    await didascalia(page, "Prima: tutte «in coda». Ora ognuna dice PERCHÉ");
    await beat(page, 2600);

    // Acceso l'interruttore, la card idonea smette di dire «dispatch spento» e
    // dice dove sta nella fila. Le altre tre non cambiano di una virgola: la
    // loro ragione non dipende dall'interruttore.
    //
    // Lo slot è occupato per davvero (tetto a 1, un agente al lavoro): il
    // dispatcher NON può reclamare queste card, quindi «aspetta uno slot» è la
    // verità e non una finestra di pochi secondi prima che parta un agente.
    await setGlobalCap(request, 1);
    await bindTopic(request, alLavoro.id, projectTopicId!, "working");
    await setAutoDispatch(request, true);
    await expect(chipOf(page, inCoda.id)).toHaveAttribute("data-kind", "slot", { timeout: 15000 });
    await expect(chipOf(page, inCoda.id)).toHaveText("in coda · 2 davanti");
    await expect(chipOf(page, bloccata.id)).toHaveAttribute("data-kind", "blocked");
    await expect(chipOf(page, rinviata.id)).toHaveAttribute("data-kind", "deferred");
    // The exhausted card is the one whose fate DOES depend on the switch: with
    // dispatch on, the dispatcher's next pass parks it in Backlog as failed
    // (server side, push `task-park-<id>`), and that pass can land inside this
    // window. Measured in the cloud VM: about 1 iteration in 15, with the
    // starting client too; the test used to pass only when its reads came
    // first. So here it either still says "attempts" in Todo, with the stalled
    // tone, or it has been parked: both are the product telling the truth. Its
    // "attempts" chip with dispatch OFF is asserted above, without a race.
    const exhaustedState = async (): Promise<string> => {
      // The server is the judge of "parked": the board drawing it is covered
      // elsewhere, and a card in flight between columns has no stable box.
      const res = await request.get(`${BASE}/api/boards/${PROJECT_ID}/tasks/${esaurita.id}`);
      const row = ((await res.json()) as { task?: { status?: string; dispatchState?: string | null } }).task;
      if (row?.status === "backlog" && row.dispatchState === "failed") return "parked";
      const chip = chipOf(page, esaurita.id);
      if (!(await chip.count())) return "none";
      return `${await chip.getAttribute("data-kind")}/${await chip.getAttribute("data-tone")}`;
    };
    await expect.poll(exhaustedState, { timeout: 10_000 }).toMatch(/^(attempts\/stalled|parked)$/);

    // Barra n.3: «aspetta uno slot» e «non partirà finché non decidi tu» non
    // sono più la stessa parola, e la differenza si vede senza leggere.
    await expect(chipOf(page, inCoda.id)).toHaveAttribute("data-tone", "queued");
    await expect(chipOf(page, bloccata.id)).toHaveAttribute("data-tone", "waiting");
    await didascalia(page, "Acceso il dispatch: «in coda · 2 davanti» ≠ «tentativi finiti»");
    await beat(page, 2600);

    // Le frasi, tutte diverse — è la barra n.1.
    const testi = await page.getByTestId("queue-reason-chip").allInnerTexts();
    expect(new Set(testi).size).toBe(testi.length);
    expect(testi.length).toBeGreaterThanOrEqual(4);

    await didascalia(page, "Sei card ferme, sei ragioni diverse");
    await beat(page, 2500);

    // I DUE VERSI DELL'ATTESA, sulla stessa schermata e senza una parola in
    // comune. Prima erano entrambi «in attesa»: «io aspetto un altro» e «altri
    // aspettano me», che sono fatti opposti — chiudere la seconda ne sblocca
    // altri. L'unico indizio era il numero davanti, e la spiegazione stava in
    // un tooltip, cioè in niente su un telefono.
    const blockingCard = page.locator(`[data-task-card="${bloccante.id}"]`);
    await expect(blockingCard.getByTestId("card-waiting-on-this")).toHaveText(/1 la aspetta/);
    const blockedCard = page.locator(`[data-task-card="${bloccata.id}"]`);
    await expect(blockedCard.getByTestId("card-blocked-by")).toContainText(`aspetta: ${BLOCCANTE}`);
    await expect(blockingCard.getByTestId("card-waiting-on-this")).not.toContainText("in attesa");
    await expect(blockedCard.getByTestId("card-blocked-by")).not.toContainText("in attesa");
    await didascalia(page, "«1 la aspetta» ≠ «aspetta: …»  —  due versi, zero parole in comune");
    await beat(page, 2600);

    // Uno scatto della colonna, allegato al task come file: il video è la prova
    // del comportamento, questo serve a leggere le sei frasi con calma.
    const colonna = page.locator('[data-testid^="kanban-column-body-"]').first();
    if (await colonna.count()) {
      await colonna.screenshot({ path: "test-results/queue-reason-todo.png" });
    }
  });

  /**
   * IL VICOLO CIECO IN REVIEW, E LA CARD CHE STA GIÀ CHIEDENDO — affiancate.
   *
   * A sinistra il caso nuovo: un padre in review con la checklist ancora
   * aperta. Sembra una consegna che aspetta una persona, ma quella persona non
   * ha mosse — approvare porta a `done`, e `done` con un sottotask aperto è
   * rifiutato — e i passi non li dispaccia nessuno da solo. Otto card così
   * nella notte del 12/08, tutte mute.
   *
   * A destra la card che quella domanda la sta GIÀ facendo, coi due bottoni:
   * ci arriva dal percorso vero (`parkedChildRaisedStall` → `askParkedChildren`,
   * scatenato spostando un figlio in backlog sotto un padre fermo). Lì «ferma»
   * non deve comparire — cancellerebbe la mossa per consigliare cose già sullo
   * schermo — ma il NUMERO degli step fermi sì: gli step non stanno in nessuna
   * colonna (la board fetcha `rootsOnly`), quindi senza quel numero il lavoro
   * fermo è invisibile. Sono due funzioni diverse — `deriveQueueReason` e la
   * sonda `probe:stalls` — e su questa riga davano risposta opposta.
   */
  test("in review: «ferma» sulla checklist congelata, «serve te» su chi già chiede", async ({ page, request }) => {
    // A) il vicolo cieco muto: padre in review, un passo ancora aperto.
    const congelato = await createTask(request, { text: "Rifare l'export dei listini", status: "review" });
    await createTask(request, { text: "Passo uno: leggere il tracciato", status: "todo", parentTaskId: congelato.id });

    // B) the REAL path of the system question: the child drops to backlog under
    // a STOPPED parent, and `askParkedChildren` moves the parent to review with
    // the two buttons. The move that raises the question stays a public PATCH.
    //
    // "Stopped" has a precise contract since 2026-09-04 (`askParkedChildren`):
    // a todo parent that has NOT spent a turn yet is a promise of work, not a
    // stall — the agent about to take it reads the open subtasks in its kickoff
    // and works them. Three queued parents had landed in review with the
    // question on top twelve seconds after their steps went back to todo. The
    // question belongs to the parent that ALREADY had a turn and came back to
    // todo without a chip: spent attempts are written only by a real agent that
    // fails, so here the suite's setup verb writes them — the same one that
    // builds "attempts exhausted" above.
    //
    // And the queue must NOT be scrolling: with the switch on, the tick marks
    // every eligible todo card `queued` the moment it is born, and a queued
    // parent is that same promise of work — the question is never asked, the
    // chip says "slot · 3 ahead" (the three cards the first scene left in the
    // queue). The first scene turns the switch ON and hands it back only in
    // `afterAll`; this scene owns its precondition instead of inheriting the
    // previous one's.
    await setAutoDispatch(request, false);
    const chiede = await createTask(request, { text: "Ripulire i redirect vecchi", status: "todo" });
    await dispatchGate(request, chiede.id, { attempts: 1 });
    // The step was being worked: since 25/11 a child already parked (todo or
    // backlog, no dispatch chip) that only changes parked column raises nothing,
    // the stall existed before. A step that stops is one that leaves work.
    const figlio = await createTask(request, { text: "Passo uno: censire i 301", status: "in_progress", parentTaskId: chiede.id });
    const giu = await request.patch(`${BASE}/api/boards/${PROJECT_ID}/tasks/${figlio.id}`, {
      data: { status: "backlog" },
    });
    expect(giu.ok(), await giu.text()).toBe(true);

    await page.goto("/");
    await openProjectBoard(page);
    const frozenCard = page.locator(`[data-task-card="${congelato.id}"]`);
    await expect(frozenCard).toBeVisible({ timeout: 10000 });

    // A) la card ferma DICE perché, e col tono che significa «non riparte da sé».
    await expect(chipOf(page, congelato.id)).toHaveAttribute("data-kind", "checklist_frozen", { timeout: 10000 });
    await expect(chipOf(page, congelato.id)).toHaveAttribute("data-tone", "stalled");
    await expect(chipOf(page, congelato.id)).toHaveText("ferma · 1 sottotask aperto");

    // B) la card che chiede tiene la sua mossa E dice quanti step ha sotto: i
    // sottotask non compaiono in nessuna colonna (la board fetcha `rootsOnly`),
    // quindi «serve te» da solo lasciava invisibile TUTTO il lavoro fermo —
    // sette padri e ventuno card il 13/08. Il numero è la parte che si legge
    // dalla colonna senza aprire il drawer; «ferma» resta fuori, perché la
    // mossa da fare è sullo schermo e cancellarla sarebbe la bugia di prima.
    const cardChiede = page.locator(`[data-task-card="${chiede.id}"]`);
    await expect(cardChiede).toBeVisible({ timeout: 10000 });
    await expect(chipOf(page, chiede.id)).toHaveAttribute("data-kind", "children_parked", { timeout: 10000 });
    await expect(chipOf(page, chiede.id)).toHaveText("serve te · 1 step fermo");
    await expect(cardChiede.getByRole("button", { name: "Rimetti in coda i sottotask" })).toBeVisible();
    await expect(cardChiede.getByRole("button", { name: "Archivia i sottotask" })).toBeVisible();

    await didascalia(page, "«ferma · 1 sottotask aperto» ≠ «serve te · 1 step fermo» — la domanda porta il suo numero");
    await beat(page, 2600);

    // Lo scatto delle due card insieme: è la prova che si legge senza il video.
    // La COLONNA, non la pagina: la review sta fuori dallo schermo a 1280, e uno
    // scatto della pagina avrebbe fotografato le card sbagliate.
    await frozenCard.scrollIntoViewIfNeeded();
    const review = page.getByTestId("kanban-column-body-review");
    await expect(review).toBeVisible();
    await review.screenshot({ path: "test-results/queue-reason-review.png" });
  });

  /**
   * CLOUD REFUSED BY EVERY ACCOUNT. A card whose repository the GitHub app refuses to all cloud
   * accounts says so in its chip, with the hour the refusal expires. Shot at phone and desktop widths.
   * The hold is the one the overflow round writes, seeded through the suite's setup verb.
   */
  test("cloud rifiutato: il chip dice fino a che ora, a 390 e a 1440", async ({ page, request }) => {
    // The cards the earlier tests left in Todo are not part of this scene: they crowd the waiting
    // group and stretch the queue, and what the group shows then depends on the order specs ran in.
    for (const key of [...createdTasks].reverse()) {
      const [pid, tid] = key.split(":");
      await deleteTask(request, pid, tid);
    }
    createdTasks.length = 0;
    // The memory floor outranks the cloud refusal in the chip. It holds only while our work runs on
    // the machine and the memory window is still filling (the first 120 s of the server's life), and
    // this spec creates that work itself (the "working" card below). So the scene reads the admission
    // verdict, records whether the floor held, and polls until it lets go, BEFORE it opens the page.
    // A reading staged by the memory scene (an earlier attempt of this file) would close it too: hand
    // the probe back first.
    test.setTimeout(150_000);
    await stageMacReading(request, null);
    const until = new Date(Date.now() + 6 * 3600_000).toISOString();
    const busy = await createTask(request, { text: "Card che tiene lo slot", status: "in_progress" });
    const refused = await createTask(request, { text: "Card col cloud rifiutato", status: "todo" });
    await setGlobalCap(request, 1);
    await bindTopic(request, busy.id, projectTopicId!, "working");
    await setAutoDispatch(request, true);
    const floorHolds = async () => {
      const res = await request.get(`${BASE}/api/system/dispatch-capacity`);
      expect(res.ok(), await res.text()).toBe(true);
      const body = (await res.json()) as { admission?: { blockedBy?: string | null; reason?: string } | null };
      return body.admission?.blockedBy === "floor" ? (body.admission.reason ?? "floor") : null;
    };
    // The case with the floor active is covered here: what it was is recorded, then it must be gone.
    const floorBefore = await floorHolds();
    // console.log, not an annotation: the CI line reporter prints the first and drops the second.
    console.log(`memory-floor-before-seed: ${floorBefore ?? "not holding"}`);
    // The window fills 120 s after the server's first reading, so the wait outlasts it.
    await expect.poll(floorHolds, { timeout: 125_000, intervals: [1000, 2000, 5000] }).toBeNull();
    // The overflow round rewrites this hold on every tick (it clears it when it finds no refusal
    // of its own), so the board keeps its overflow off: the seeded hold is then the only writer.
    const noOverflow = await request.patch(`${BASE}/api/boards/${PROJECT_ID}/settings`, { data: { dispatchOverflow: false } });
    expect(noOverflow.ok(), await noOverflow.text()).toBe(true);
    try {
      await dispatchGate(request, refused.id, { cloudRefusal: { repo: "acme/widgets", until } });

      await page.goto("/");
      await openProjectBoard(page);
      await openWaitingGroup(page);
      await expect(page.locator(`[data-task-card="${refused.id}"]`)).toBeVisible({ timeout: 10000 });
      const chip = chipOf(page, refused.id);
      await expect(chip).toHaveAttribute("data-kind", "cloud_refused", { timeout: 15000 });
      await expect(chip).toHaveText(/^cloud rifiutato fino alle \d{1,2}[:.]\d{2} · .*acme\/widgets/);

      for (const [name, width, height] of [["390", 390, 844], ["1440", 1440, 900]] as const) {
        await page.setViewportSize({ width, height });
        // The layout swap re-renders the column: the waiting group may fold again and the old
        // elements are detached, so open it and resolve the card and the chip afresh.
        await openWaitingGroup(page);
        const card = page.locator(`[data-task-card="${refused.id}"]`);
        await expect(card).toBeVisible({ timeout: 10000 });
        await card.scrollIntoViewIfNeeded();
        const freshChip = chipOf(page, refused.id);
        await expect(freshChip).toBeVisible();
        await expect(freshChip).toHaveAttribute("data-kind", "cloud_refused");
        // The text stays readable and inside the card border.
        const box = await freshChip.boundingBox();
        const cardBox = await card.boundingBox();
        expect(box && cardBox && box.x >= cardBox.x - 1 && box.x + box.width <= cardBox.x + cardBox.width + 1).toBe(true);
        await page.screenshot({ path: `test-results/queue-reason-cloud-refused-${name}.png` });
      }
    } finally {
      // Hand the board back as the next scenes expect it: overflow on and no auto dispatch.
      await request.patch(`${BASE}/api/boards/${PROJECT_ID}/settings`, { data: { dispatchOverflow: true } }).catch(() => {});
      await setAutoDispatch(request, false).catch(() => {});
    }
  });

  /**
   * THE MAC OUT OF MEMORY, SAID ON THE CARD. On 18/12/2026 at 16:40 the swap
   * stood at 4.7 GB of 6, grown by more than a gigabyte in a quarter of an
   * hour, with 110 MB free, and the dispatcher kept admitting cards. The gate
   * now closes on it, and the card that waits must say THAT, not a generic
   * "the machine has no room": the sentence with the swap numbers travels in
   * the chip's tooltip and as the dispatcher's line in the card's thread.
   *
   * The reading is staged (a Linux runner is never a Mac in swap); everything
   * after it is production: the verdict of `mac-memory-pressure-gate.ts`, the
   * resource block, the tick that holds the queue, the chip, the thread line.
   */
  test("Mac in swap: the waiting card says «Memoria sotto pressione (swap)»", async ({ page, request }) => {
    await setAutoDispatch(request, false);
    // Room in the cap, so the only thing that can hold the card is the gate:
    // the first scene leaves the cap at 1 with its slot taken.
    await setGlobalCap(request, 8);
    const reason = await stageMacReading(request, {
      swapUsedMB: Math.round(4.7 * 1024),
      swapTotalMB: 6 * 1024,
      swapGrowthMB: Math.round(1.2 * 1024),
      availMB: 110,
    });
    expect(reason).toMatch(/^Memoria sotto pressione \(swap\): /);
    expect(reason).toContain("4,7 GB su 6,0");

    const card = await createTask(request, { text: "Rigenerare le miniature del catalogo", status: "todo" });
    await setAutoDispatch(request, true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await openProjectBoard(page);
    await openWaitingGroup(page);
    const cardEl = page.locator(`[data-task-card="${card.id}"]`);
    await expect(cardEl).toBeVisible({ timeout: 10000 });
    // The chip: the whole machine is held, and its tooltip carries the gate's sentence.
    await expect(chipOf(page, card.id)).toHaveAttribute("data-kind", "resource_floor", { timeout: 15000 });
    await expect(chipOf(page, card.id)).toHaveAttribute("title", new RegExp(escapeRe(reason!)));

    // The thread: the dispatcher's line, the same sentence, readable without hovering.
    await cardEl.getByText("Rigenerare le miniature del catalogo").click();
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer).toBeVisible({ timeout: 10000 });
    // The line is the dispatcher's chronicle, which the drawer keeps under Details (KANBAN-104).
    await drawer.getByTestId("task-details-toggle").click();
    const line = drawer.getByTestId("task-chronicle").getByText(reason!, { exact: false });
    await expect(line).toBeVisible({ timeout: 15000 });
    await line.scrollIntoViewIfNeeded();
    await didascalia(page, "Mac in swap: la card dice «Memoria sotto pressione (swap)», con i numeri");
    await beat(page, 2600);
    await page.screenshot({ path: "test-results/queue-reason-memory-swap-1440.png" });

    // The phone: the same card, opened from its address (the phone layout
    // swaps the board for one column and drops the side drawer on resize).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/task/${card.id}`);
    const phoneChip = page.getByTestId("queue-reason-chip").first();
    await expect(phoneChip).toHaveAttribute("data-kind", "resource_floor", { timeout: 20000 });
    await expect(phoneChip).toHaveAttribute("title", new RegExp(escapeRe(reason!)));
    await page.getByTestId("task-details-toggle").click();
    const phoneLine = page.getByTestId("task-chronicle").getByText(reason!, { exact: false });
    await expect(phoneLine).toBeVisible({ timeout: 10000 });
    await phoneLine.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/queue-reason-memory-swap-390.png" });

    await setAutoDispatch(request, false);
    await stageMacReading(request, null);
  });

  test("le etichette di visibilità restano un'altra cosa, e non si mescolano", async ({ page, request }) => {
    // Barra n.4. `visibile`/`invisibile`/`decisione` dicono CHI chiude la card
    // e si derivano alla consegna; la ragione della coda dice perché non è
    // ancora partita. Confonderle è il difetto che questa card chiude, quindi
    // qui si pinna che convivono senza sovrascriversi.
    const t = await createTask(request, { text: "Card con etichetta e ragione", status: "todo" });
    const res = await request.put(`${BASE}/api/boards/${PROJECT_ID}/tasks/${t.id}/labels`, {
      data: { labels: ["visibile"] },
    });
    expect(res.ok(), await res.text()).toBe(true);

    await page.goto("/");
    await openProjectBoard(page);
    const card = page.locator(`[data-task-card="${t.id}"]`);
    await expect(card).toBeVisible({ timeout: 10000 });
    await expect(card.getByTestId("queue-reason-chip")).toBeVisible();
    await expect(card.getByText("visibile", { exact: true })).toBeVisible();
  });
});
