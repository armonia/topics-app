/**
 * «REMOVED FOLDERS» ON THE SETTINGS PAGE (openspec worktrees, WORKTREE-09).
 *
 * Topics' own Trash is faked at its routes, save for the two cases that give the
 * server a real folder: one comes back to the disk, the other leaves it for good,
 * signed by the person. The pictures go to test-results/visual-proof.
 *
 * @covers WORKTREE-09, CHAT-DELETE-01, BUNDLE-TOAST-03
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { appOnThisComputer, forgetKey } from "./helpers/home-files";
import { E2E_BASE, E2E_DATA_DIR, testServerEnv } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import type { RemovedFolder, RemovedFolderInside, RemovedFolderKeptBy } from "../../shared/removed-folders";

hermetic(test);
test.use({ video: VIDEO_ON });
test.afterEach(() => { forgetKey(); });

const DAY = 86_400_000;
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

/** Opens the page at an address. The app listens only after its first read of the panes, so it is sent again until the page shows. */
async function openPlace(page: Page, place: string) {
  await expect(async () => {
    await page.evaluate((hash) => {
      window.location.hash = hash;
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
    }, `#impostazioni/${place}`);
    await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", place.split("/")[0]!);
}

type Kept = { by: RemovedFolderKeptBy; because: string; hours?: number } | null;

function entry(key: string, name: string, from: string, work: { card?: string; title: string | null; files?: boolean; chat?: boolean }, removedDaysAgo: number, megabytes: number, kept: Kept): RemovedFolder {
  const at = Date.now() - removedDaysAgo * DAY;
  return {
    id: key, name, from, card: work.card ?? null, title: work.title, files: work.files ?? false, chat: work.chat ?? false,
    at: new Date(at).toISOString(), bytes: megabytes * 1024 * 1024,
    deletedAt: kept ? null : new Date(at + 7 * DAY).toISOString(),
    keptBecause: kept?.because ?? null, keptBy: kept?.by ?? null, holdHours: kept?.hours ?? null,
  };
}

/** A working copy: of a card, or of a chat with none. */
const copy = (project: string, name: string, work: { card?: string; title: string }, days: number, megabytes: number, kept: Kept) =>
  entry(name, name, `/home/anna/.topics/worktrees/${project}/${name}`, work, days, megabytes, kept);

/** The evidence of a chat: its folder is named after an id, which the page never says. */
const evidence = (key: string, id: string, title: string | null, days: number, megabytes: number) =>
  entry(key, id, `/home/anna/.topics/media/chat-evidence/${id}`, { title, files: true }, days, megabytes, null);

const FLYER = "3f2a9c1e-7b44-4d0a-9a51-0c2f6e8b1d77";
const UNNAMED = "c81d4e2a-5f19-4a7b-8e33-91b0d6f4a205";
const CARD = "9b1de4c2-0a6f-4e58-b2d1-7c4a93e5f810";

// The oldest first, as the server gives them.
const ROWS = (): RemovedFolder[] => [
  copy("cucina", "video-della-ricetta", { card: CARD, title: "Montare il video della ricetta" }, 12, 104, { by: "files", because: "file ignorato suo: out/" }),
  copy("itinerario", "tappe-in-giappone", { card: CARD, title: "Ordinare le tappe del viaggio in Giappone" }, 9, 48, { by: "work", because: "commit non pubblicati: 2" }),
  copy("studio-rossi", "modulo-contatti", { title: "Rifare il modulo dei contatti" }, 8, 112, { by: "clock", hours: 20, because: "Topics non elimina niente finché non è rimasto acceso altre 20 ore: è appena partito, è stato spento a lungo, o l'orologio del computer è cambiato" }),
  copy("sito-di-anna", "accesso-con-passkey", { card: CARD, title: "Accedere con una passkey invece della password" }, 4, 286, null),
  copy("ristorante", "menu-estivo", { card: CARD, title: "Impaginare il menu estivo" }, 3, 7, { by: "card", because: "la sua card è aperta" }),
  copy("vacanze", "amber-otter", { title: "Cercare i voli per Lisbona" }, 3, 19, null),
  evidence("volantino", FLYER, "Bozza del volantino", 1, 31),
  evidence("senza-nome", UNNAMED, null, 1, 5),
];

const MB = 1024 * 1024;

/** What the one folder that waits for a person holds: ten of 23, the repository first. */
const INSIDE = (): RemovedFolderInside => ({
  files: [
    { path: "out/montaggio/", bytes: 22 * MB },
    { path: "out/ricetta-finale.mp4", bytes: 48 * MB },
    { path: "out/prova-audio.wav", bytes: 9 * MB },
    { path: "out/copertina.psd", bytes: 6 * MB },
    ...Array.from({ length: 6 }, (_, at) => ({ path: `out/fotogrammi/impasto-${at + 1}.png`, bytes: (20 - at) * 64 * 1024 })),
  ],
  count: 23, repositories: 1, bytes: 104 * MB, toldByGit: true,
});

/** The fake Trash: what its routes answer, and what they were asked. */
async function stage(page: Page, start: { own?: boolean; folders?: RemovedFolder[]; broken?: boolean } = {}) {
  const state = { own: start.own ?? true, folders: start.folders ?? ROWS(), broken: start.broken ?? false, asked: [] as string[], hold: null as Promise<void> | null, unreadable: null as string | null, unsigned: false, deleted: [] as string[] };
  await page.route("**/api/removed-folders", (route) => route.fulfill(state.broken ? json({ error: "Internal Server Error" }, 500) : json({ own: state.own, folders: state.folders })));
  await page.route("**/api/removed-folders/*/inside", (route) => route.fulfill(state.unreadable ? json({ error: state.unreadable }, 409) : json(INSIDE())));
  await page.route("**/api/removed-folders/*/delete", (route) => {
    if (state.unsigned) return route.fulfill(json({ error: "only the person can do it", code: "person_only" }, 403));
    state.deleted.push(new URL(route.request().url()).pathname.split("/")[3]!);
    return route.fulfill(json({ ok: true }));
  });
  await page.route("**/api/removed-folders/*/restore", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3]!;
    state.asked.push(id);
    await state.hold;
    const found = state.folders.find((f) => f.id === id)!;
    if (id === "menu-estivo" || id === "senza-nome") return route.fulfill(json({ error: `${found.from} esiste già: spostalo e riprova` }, 409));
    return route.fulfill(json({ ok: true, path: found.from, outOfGit: id === "modulo-contatti" }));
  });
  return state;
}

const section = (page: Page) => page.getByTestId("removed-folders");
const row = (page: Page, name: string) => section(page).getByTestId("removed-folder").filter({ hasText: name });
const button = (page: Page, name: string) => row(page, name).getByTestId("removed-folder-restore");
const remove = (page: Page, name: string) => row(page, name).getByTestId("removed-folder-delete");
const question = (page: Page, title: string) => page.getByRole("dialog", { name: `Eliminare per sempre «${title}»?` });
const forGood = (page: Page, title: string) => question(page, title).getByRole("button", { name: /^Elimina per sempre/ });
/** The evidence nobody named: its heading is also the second line of the named one. */
const unnamed = (page: Page) => row(page, "Immagini e file di prova").filter({ hasNotText: "Bozza del volantino" });

/** No id anywhere in the section: words, accessible names and tooltips. */
async function expectNoId(page: Page) {
  const said = await section(page).evaluate((el) => [el.textContent ?? "", ...[...el.querySelectorAll("*")].flatMap((node) => ["aria-label", "data-tip", "title"].map((name) => node.getAttribute(name) ?? ""))].join("\n"));
  expect(said).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
}

async function open(page: Page) {
  await goToApp(page);
  await openPlace(page, "agents/removedFolders");
}

test("each row says whose work it was, when it goes or why it stays, and never an id", async ({ page }) => {
  await stage(page);
  await open(page);
  await expect(section(page)).toContainText("Puoi riprenderle per 7 giorni, poi Topics le elimina; prima se il disco è quasi pieno.");
  await expect(section(page).getByTestId("removed-folder")).toHaveCount(8);
  await expect(row(page, "accesso-con-passkey")).toContainText("Accedere con una passkey invece della password");
  await expect(row(page, "accesso-con-passkey")).toContainText("Copia di lavoro accesso-con-passkey");
  await expect(row(page, "accesso-con-passkey")).toContainText("Tolta 4 giorni fa. Topics la elimina fra 3 giorni.");
  await expect(row(page, "accesso-con-passkey")).toContainText("286 MB");
  await expect(row(page, "menu-estivo")).toContainText("Resta finché la sua card non è chiusa.");
  await expect(row(page, "tappe-in-giappone")).toContainText("Tolta 9 giorni fa. Resta: il suo lavoro potrebbe non essere pubblicato.");
  await expect(row(page, "tappe-in-giappone").getByTestId("removed-folder-fate")).toHaveAttribute("data-tip", "commit non pubblicati: 2");
  await expect(row(page, "video-della-ricetta")).toContainText("Tolta 12 giorni fa. Resta: ha dentro file che non esistono altrove.");
  await expect(row(page, "video-della-ricetta").getByTestId("removed-folder-fate")).toHaveAttribute("data-tip", "file ignorato suo: out/");
  await expect(row(page, "modulo-contatti")).toContainText("Resta: prima di eliminarla, Topics deve restare acceso altre 20 ore.");
  await expect(row(page, "amber-otter")).toContainText("Cercare i voli per Lisbona");
  await expect(row(page, "Bozza del volantino")).toContainText("Immagini e file di prova");
  await expect(unnamed(page)).toHaveCount(1);
  await expect(button(page, "Bozza del volantino")).toHaveAccessibleName("Rimetti a posto Bozza del volantino");
  await expect(row(page, "menu-estivo").getByText("Impaginare il menu estivo", { exact: true })).toHaveAttribute("data-tip", "/home/anna/.topics/worktrees/ristorante/menu-estivo");
  await expectNoId(page);

  await button(page, "Bozza del volantino").click();
  await expect(row(page, "Bozza del volantino").getByTestId("removed-folder-back")).toHaveText("È tornata in /home/anna/.topics/media/chat-evidence/…");
  await unnamed(page).getByTestId("removed-folder-restore").click();
  await expect(unnamed(page).getByTestId("removed-folder-refused")).toHaveText("Non è tornata: /home/anna/.topics/media/chat-evidence/… esiste già: spostalo e riprova");
  await expectNoId(page);
});

test("the button puts a folder back with no question, and cannot be pressed twice", async ({ page }) => {
  const state = await stage(page);
  await open(page);
  let release!: () => void;
  state.hold = new Promise<void>((done) => { release = done; });
  await button(page, "accesso-con-passkey").click();
  await expect(button(page, "accesso-con-passkey")).toBeDisabled();
  await expect(button(page, "accesso-con-passkey").locator("[data-spinner]")).toBeVisible();
  await button(page, "accesso-con-passkey").click({ force: true });
  release();
  await expect(row(page, "accesso-con-passkey").getByTestId("removed-folder-back")).toHaveText("È tornata in /home/anna/.topics/worktrees/sito-di-anna/accesso-con-passkey");
  await expect(button(page, "accesso-con-passkey")).toHaveCount(0);
  expect(state.asked).toEqual(["accesso-con-passkey"]);

  await button(page, "modulo-contatti").click();
  await expect(row(page, "modulo-contatti")).toContainText("È tornata in /home/anna/.topics/worktrees/studio-rossi/modulo-contatti");
  await expect(row(page, "modulo-contatti")).toContainText("Il suo progetto non è più al suo posto: git non la vede.");
});

test("a refusal says why on the row, and the button can be pressed again", async ({ page }) => {
  const state = await stage(page);
  await open(page);
  await button(page, "menu-estivo").click();
  await expect(row(page, "menu-estivo").getByTestId("removed-folder-refused")).toHaveText("Non è tornata: /home/anna/.topics/worktrees/ristorante/menu-estivo esiste già: spostalo e riprova");
  await expect(button(page, "menu-estivo")).toBeEnabled();
  await button(page, "menu-estivo").click();
  await expect.poll(() => state.asked).toEqual(["menu-estivo", "menu-estivo"]);
});

test("a list that cannot be read offers Retry", async ({ page }) => {
  const state = await stage(page, { broken: true });
  await open(page);
  await expect(section(page)).toContainText("Cartelle tolte: non si leggono");
  state.broken = false;
  await page.getByTestId("removed-folders-retry").click();
  await expect(section(page).getByTestId("removed-folder")).toHaveCount(8);
});

test("nothing in there is one line where Topics uses its own Trash, and nothing at all where it does not", async ({ page }) => {
  const state = await stage(page, { folders: [] });
  await open(page);
  await expect(section(page)).toContainText("Nessuna. Quando Topics toglie la cartella di un lavoro finito, puoi riprenderla da qui, di solito per 7 giorni.");
  await expect(section(page).getByTestId("removed-folder")).toHaveCount(0);

  state.own = false;
  const answered = page.waitForResponse("**/api/removed-folders");
  await page.reload();
  await openPlace(page, "agents");
  await answered;
  await expect(page.getByTestId("worktrees-preview")).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  const searched = page.waitForResponse("**/api/removed-folders");
  await page.getByTestId("settings-search").fill("cestino");
  await searched;
  await expect(page.getByTestId("settings-hit-removedFolders")).toHaveCount(0);
});

test("a folder that waits for a person is deleted for good only after the names of what is lost", async ({ page }) => {
  const [title, name] = ["Montare il video della ricetta", "video-della-ricetta"];
  const state = await stage(page);
  await open(page);
  await expect(section(page).getByTestId("removed-folder-delete")).toHaveCount(1);
  await expect(remove(page, name)).toHaveAccessibleName(`Elimina ${title}`);

  await remove(page, name).click();
  await expect(question(page, title)).toContainText("Dentro ci sono 23 file che non esistono altrove, 104 MB in tutto. Dopo non si possono più riprendere.");
  const lost = question(page, title).getByRole("listitem");
  await expect(lost).toHaveCount(11);
  await expect(lost.first()).toHaveText(/^out\/montaggio\/ repository git\s*22 MB$/);
  await expect(lost.nth(1)).toHaveText(/^out\/ricetta-finale\.mp4\s*48 MB$/);
  await expect(lost.last()).toHaveText("e altri 13");
  await expect(question(page, title)).toContainText("I commit del progetto restano. Quelli dei repository che ci sono dentro si perdono.");
  await question(page, title).getByRole("button", { name: "Annulla" }).click();
  await expect(question(page, title)).toHaveCount(0);
  await expect(remove(page, name)).toBeEnabled();
  expect(state.deleted).toEqual([]);

  await remove(page, name).click();
  await forGood(page, title).click();
  await expect(row(page, name).getByTestId("removed-folder-deleted")).toHaveText("Eliminata per sempre.");
  await expect(row(page, name).getByRole("button")).toHaveCount(0);
  expect(state.deleted).toEqual([name]);
});

test("what cannot be read is not asked about, and a missing signature is said in words", async ({ page }) => {
  const [title, name] = ["Montare il video della ricetta", "video-della-ricetta"];
  const state = await stage(page);
  await open(page);
  const refused = row(page, name).getByTestId("removed-folder-refused");
  state.unreadable = "la cartella non si legge tutta: Permission denied";
  await remove(page, name).click();
  await expect(refused).toHaveText("Non si elimina, perché non si riesce a vedere che cosa c’è dentro: la cartella non si legge tutta: Permission denied");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  state.unreadable = null;
  state.unsigned = true;
  await remove(page, name).click();
  await forGood(page, title).click();
  await expect(refused).toHaveText("Non è stata eliminata: serve la tua firma. Puoi farlo solo tu, dall’app Topics.");
  await expect(remove(page, name)).toBeEnabled();
  expect(state.deleted).toEqual([]);
});

/** A real entry of the server's own Trash. Places of its own at every run: the server refuses to put a folder where the last run left it. */
const trash = () => join(testServerEnv().TOPICS_HOME!, "removed-folders");
function put(name: string, title: string, daysAgo: number, onlyHere: string | null) {
  const at = Date.now() - daysAgo * DAY;
  const id = `${at}-a1b2c3`;
  const [inTrash, from] = [join(trash(), id), join(E2E_DATA_DIR, "was-here", id, name)];
  mkdirSync(join(inTrash, "folder"), { recursive: true });
  mkdirSync(dirname(from), { recursive: true });
  writeFileSync(join(inTrash, "folder", "menu.md"), "antipasti");
  writeFileSync(join(inTrash, "entry.json"), JSON.stringify({
    version: 1, id, from, name, repo: null, branch: null, head: null, task: null,
    title, files: false, only_here: onlyHere, looked_ms: Date.now(), at: new Date(at).toISOString(), bytes: 9,
  }));
  return { inTrash, from };
}

for (const signs of [false, true]) {
  test(`with the server's own answers, a folder ${signs ? "leaves the disk when the person signs" : "stays on the disk with no signature"}`, async ({ page, request }) => {
    const title = "Montare il video della torta";
    rmSync(trash(), { recursive: true, force: true });
    const { inTrash } = put("video-della-torta", title, 30, "file ignorato suo: out/");
    mkdirSync(join(inTrash, "folder", "out"));
    // 3 KB with `menu.md`.
    writeFileSync(join(inTrash, "folder", "out", "torta.mp4"), "v".repeat(3 * 1024 - "antipasti".length));
    if (signs) await appOnThisComputer(page, request, E2E_BASE);

    await open(page);
    await remove(page, title).click();
    // No project to ask: nobody can say which files are elsewhere.
    await expect(question(page, title)).toContainText("Dentro ci sono 2 file, 3 KB in tutto, e non si sa quali esistano altrove. Dopo non si possono più riprendere.");
    await expect(question(page, title).getByRole("listitem").first()).toContainText("out/torta.mp4");
    await forGood(page, title).click();
    if (signs) {
      await expect(row(page, title).getByTestId("removed-folder-deleted")).toHaveText("Eliminata per sempre.");
    } else {
      await expect(row(page, title).getByTestId("removed-folder-refused")).toHaveText("Non è stata eliminata: serve la tua firma. Puoi farlo solo tu, dall’app Topics.");
    }
    expect(existsSync(inTrash)).toBe(!signs);
  });
}

test("with the server's own answers, the button puts the folder back on the disk", async ({ page }) => {
  rmSync(trash(), { recursive: true, force: true });
  const { inTrash, from } = put("menu-invernale", "Impaginare il menu invernale", 3, null);
  put("video-della-torta", "Montare il video della torta", 30, "file ignorato suo: out/");

  await open(page);
  await expect(row(page, "Montare il video della torta")).toContainText("Tolta 30 giorni fa. Resta: ha dentro file che non esistono altrove.");
  const mine = row(page, "Impaginare il menu invernale");
  await expect(mine).toContainText("Copia di lavoro menu-invernale");
  await expect(mine).toContainText("Tolta 3 giorni fa. Topics la elimina fra 4 giorni.");
  await button(page, "Impaginare il menu invernale").click();
  await expect(mine.getByTestId("removed-folder-back")).toHaveText(`È tornata in ${from}`);
  expect(readFileSync(join(from, "menu.md"), "utf8")).toBe("antipasti");
  expect(existsSync(inTrash)).toBe(false);

  const answered = page.waitForResponse("**/api/removed-folders");
  await page.reload();
  await openPlace(page, "agents/removedFolders");
  await answered;
  await expect(mine).toHaveCount(0);
});

test("the search finds the section by its words", async ({ page }) => {
  await stage(page);
  await goToApp(page);
  await openPlace(page, "appearance");
  for (const words of ["cestino", "cartelle tolte", "trash", "removed folders"]) {
    await page.getByTestId("settings-search").fill(words);
    await expect(page.getByTestId("settings-hit-removedFolders"), words).toBeVisible();
  }
  await page.getByTestId("settings-hit-removedFolders").click();
  await expect(section(page)).toBeInViewport();
});

test("the files of a deleted chat say so, go back each to its place, and a place that is taken is named", async ({ page }) => {
  const chat = entry("regalo", "Regalo per Marta", "", { title: "Regalo per Marta", chat: true }, 20, 3, { by: "files", because: "i file di una chat eliminata: li elimina solo una persona" });
  await stage(page, { folders: [chat] });
  const taken = "un file è tornato al suo posto, il resto è ancora nel cestino di Topics: /home/anna/preventivo.pdf esiste già: spostalo e riprova";
  let free = false;
  // Registered last, so it answers before the one of the stage.
  await page.route("**/api/removed-folders/*/restore", (route) => route.fulfill(free ? json({ ok: true, path: "", outOfGit: false }) : json({ error: taken }, 409)));
  await open(page);
  const mine = row(page, "Regalo per Marta");
  await expect(mine).toContainText("File di una chat eliminata");
  await expect(mine).not.toContainText("Copia di lavoro");
  await expect(mine).toContainText("Tolta 20 giorni fa. Resta: ha dentro file che non esistono altrove.");
  await expect(mine.getByTestId("removed-folder-delete")).toBeVisible();
  await expect(mine.getByText("Regalo per Marta", { exact: true })).not.toHaveAttribute("data-tip");

  await button(page, "Regalo per Marta").click();
  await expect(mine.getByTestId("removed-folder-refused")).toHaveText(`Non tutti i file sono tornati: ${taken}`);
  free = true;
  await button(page, "Regalo per Marta").click();
  await expect(mine.getByTestId("removed-folder-back")).toHaveText("Ogni file è tornato dov’era.");
});

for (const own of [true, false]) {
  test(`the question before a chat is deleted ${own ? "says where its files wait when Topics keeps them" : "names the Trash of the computer when there is one"}`, async ({ page, request }) => {
    const chat = await createTopic(request, "Regalo per Marta");
    await resetPaneStore(request, [chat.id]);
    await page.route(`**/api/topics/${chat.id}/deletion`, (route) => route.fulfill(json({
      topicId: chat.id, name: "Regalo per Marta", messages: 2, openCards: [], childChats: 0, turnRunning: false, subagents: 0, runningSubagents: 0,
      trash: !own, ownTrash: own, memoryCards: [], cardsWithoutOrigin: 0, unreachableEngines: [], token: "t",
    })));
    await page.route(`**/api/topics/${chat.id}/deletion/files?*`, (route) => route.fulfill(json({ files: [{ name: "preventivo.pdf", folder: "~/uploads" }], sharedFiles: [] })));
    await goToApp(page);
    await page.keyboard.press("Escape");
    await page.getByRole("treeitem", { name: "Regalo per Marta", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Elimina per sempre" }).click();
    const ask = page.getByTestId("delete-chat-dialog");
    await expect(ask.getByTestId("delete-chat-files")).toContainText("preventivo.pdf");
    const ours = "I file che spariscono vanno nel cestino di Topics e ci restano finché non li elimini tu: li trovi in Impostazioni › Copie di lavoro, alla voce «Cartelle tolte». Messaggi e ricerca non si recuperano.";
    if (own) await expect(ask.getByTestId("delete-chat-own-trash")).toHaveText(ours);
    else await expect(ask.getByTestId("delete-chat-own-trash")).toHaveCount(0);
    await expect(ask.getByText("Cestino di questo computer")).toHaveCount(own ? 0 : 1);
    await page.screenshot({ path: `test-results/visual-proof/delete-chat-${own ? "own" : "system"}-trash-it.png`, animations: "disabled" });
  });
}

test("the network drops once while this page is on its way: it opens all the same, with no error page", async ({ page }) => {
  await stage(page);
  let cut = 0;
  await page.route(/\/assets\/AgentSettings-[^/?]*\.js(\?.*)?$/, (route) => {
    if (cut > 0 || route.request().method() !== "GET") return route.continue();
    cut += 1;
    return route.abort("connectionreset");
  });
  await open(page);
  await expect(section(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Nuova versione disponibile" })).toHaveCount(0);
  expect(cut, "the page was asked for and cut").toBe(1);
});

const WIDTHS = [[1440, 900], [390, 844]] as const;

/** The section in the middle of the window, nothing out sideways, and its picture. */
async function shoot(page: Page, name: string) {
  await openPlace(page, "agents/removedFolders");
  await expect(section(page)).toBeVisible();
  await section(page).evaluate((el) => el.scrollIntoView({ block: "center" }));
  const sideways = await page.getByTestId("settings-body").evaluate((body) => body.scrollWidth - body.clientWidth);
  expect.soft(sideways, name).toBeLessThanOrEqual(1);
  // The light of the address has to be out before the picture.
  await expect(page.locator('[data-setting="removedFolders"]')).not.toHaveAttribute("data-lit", "true");
  await page.screenshot({ path: `test-results/visual-proof/${name}.png`, animations: "disabled" });
}

for (const [width, height] of WIDTHS) {
  for (const [list, folders] of [["full", ROWS], ["empty", () => [] as RemovedFolder[]]] as const) {
    test(`pictures, ${list} list at ${width}, light and dark`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await stage(page, { folders: folders() });
      await goToApp(page);
      await openPlace(page, "appearance");
      await page.getByTestId("settings-theme-system").click();
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
        await openPlace(page, "appearance");
        await shoot(page, `removed-folders-${list}-${width}-${scheme}-it`);
      }
    });
  }
}

for (const [width, height] of WIDTHS) {
  test(`pictures, the question before a deletion at ${width}, light and dark`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await stage(page);
    await goToApp(page);
    await openPlace(page, "appearance");
    await page.getByTestId("settings-theme-system").click();
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
      await openPlace(page, "agents/removedFolders");
      await remove(page, "video-della-ricetta").click();
      const ask = question(page, "Montare il video della ricetta");
      await expect(ask.getByRole("listitem")).toHaveCount(11);
      // Ten names and the line that counts the others, with nothing to scroll: a list cut between two rows looks finished.
      await expect(ask.getByRole("listitem").last()).toBeInViewport({ ratio: 1 });
      const sideways = await ask.evaluate((el) => Math.max(...[el, ...el.querySelectorAll("*")].map((node) => node.scrollWidth - node.clientWidth)));
      expect.soft(sideways, `${width} ${scheme}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: `test-results/visual-proof/removed-folders-question-${width}-${scheme}-it.png`, animations: "disabled" });
      await ask.getByRole("button", { name: "Annulla" }).click();
      await expect(ask).toHaveCount(0);
    }
  });
}

// Last: the language it chooses stays on the server until the next spec file resets it.
test("pictures, full and empty at 1440 light, in English", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const state = await stage(page);
  await goToApp(page);
  // The two places the app reads it from: the browser's copy paints the first frame, the server's comes right after.
  await page.request.put("/api/ui-state/settings", { data: { language: "en" } });
  await page.addInitScript(() => {
    const kept = JSON.parse(localStorage.getItem("app-settings") ?? "{}") as Record<string, unknown>;
    localStorage.setItem("app-settings", JSON.stringify({ ...kept, language: "en" }));
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await shoot(page, "removed-folders-full-1440-light-en");
  await expect(section(page)).toContainText("You can take them back for 7 days, then Topics deletes them; sooner if the disk is almost full.");
  await expect(row(page, "accesso-con-passkey")).toContainText("Removed 4 days ago. Topics deletes it in 3 days.");

  state.folders = [];
  await page.reload();
  await shoot(page, "removed-folders-empty-1440-light-en");
  await expect(section(page)).toContainText("None. When Topics removes the folder of finished work, you can take it back from here, usually for 7 days.");
});
