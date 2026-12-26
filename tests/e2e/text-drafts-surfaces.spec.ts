/**
 * Every surface whose text field got a draft, on screen after a reload.
 *
 * Each test writes in the field, reloads, opens the same field again, takes the
 * four widths of the design-system gate, and only then asserts the text. The
 * order matters: on a build without drafts the shots are still taken, with the
 * field empty, and those are the "before" of
 * openspec/changes/text-drafts/visual-proof.json.
 *
 * The registry of the agents and the scheduled jobs are faked, as in
 * agents-config.spec.ts and automations.spec.ts; the rest is the real server.
 *
 * @covers TDRAFT-01
 * @covers TDRAFT-04
 * @covers WINDOW-08
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { projectIdForPath } from "../../shared/board";
import { projectPanesKey } from "../../shared/project-keys";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import {
  createTopic,
  deleteTask,
  deleteTopic,
  resetPaneStore,
  resetProjectPanes,
  seedProjectInnerChats,
  seedProjectInnerPanes,
  seedProjectPane,
} from "./helpers/api-fixtures";
import { openAgentPage } from "./helpers/agents-door";
import { startFakeHub } from "./helpers/fake-hub";
import { canonicalTmpDir, cleanupFileProject, removeTmpDir, seedFileProject } from "./helpers/file-project";
import { ospite } from "./helpers/ospite";
import { openTabSheet } from "./helpers/tab-sheet";
import { E2E_BASE, E2E_TUNNEL_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 180_000 });

const API = `${E2E_BASE}/api`;
const SHOTS = "test-results/visual-proof";
const DESKTOP = { width: 1440, height: 900 };
const SIZES = [DESKTOP, { width: 3440, height: 1440 }, { width: 768, height: 1024 }, { width: 375, height: 812 }];
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(DESKTOP);
});

const shown = (target: Locator, timeout: number) => target.waitFor({ state: "visible", timeout }).then(() => true, () => false);

/** Visible now, and not dropped while the layout of a new width settles. */
async function stays(field: Locator): Promise<boolean> {
  return (await shown(field, 3_000)) && !(await field.waitFor({ state: "hidden", timeout: 700 }).then(() => true, () => false));
}

/**
 * The field at the four widths. A width can move the pane to another layout and
 * mount it again, closing the form: `reopen` opens it as a person would, and the
 * draft has to be there again.
 */
async function shoot(page: Page, name: string, field: Locator, reopen: () => Promise<void>): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const size of SIZES) {
    await page.setViewportSize(size);
    await expect(async () => {
      if (!(await stays(field))) await reopen();
      // Only when it is out of sight, a dialog that scrolls inside included: scrolling to a wide editor would also move it sideways.
      await field.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        if (!hit || !el.contains(hit)) el.scrollIntoView({ block: "center" });
      }, undefined, { timeout: 2_000 });
      await expect(field, `${name} at ${size.width}px`).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 40_000 });
    await page.screenshot({ path: `${SHOTS}/${name}-${size.width}.png`, animations: "disabled" });
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
}

test.describe("Drafts of a card and of a worktree", () => {
  const repo = canonicalTmpDir("e2e-draft-card");
  const board = projectIdForPath(repo);
  const description = "The export button does nothing on the second click.";
  /** Two of them: the sidebar draws a section per worktree only from the second on. */
  const worktrees: string[] = [];
  const topics: string[] = [];
  let taskId = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(repo, { recursive: true });
    writeFileSync(`${repo}/count.txt`, "one\ntwo\nthree\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    const project = (await (await request.post(`${API}/projects`, { data: { name: "draft-card", path: repo } })).json()) as { id: string };
    for (const name of ["Export fix", "Import fix"]) {
      const { id } = (await (await request.post(`${API}/worktrees`, { data: { project_id: project.id, mode: "branch", base_ref: "main" } })).json()) as { id: string };
      worktrees.push(id);
      let absPath = "";
      await expect.poll(async () => {
        const row = (await (await request.get(`${API}/worktrees/${id}`)).json()) as { status: string; absPath: string };
        absPath = row.absPath;
        return row.status;
      }, { timeout: 20_000 }).toBe("ready");
      // Only the card's own: the same commit on both branches reads as work that is already elsewhere.
      if (worktrees.length === 1) {
        writeFileSync(`${absPath}/count.txt`, "one\ntwo\nTHREE\nfour\n");
        git(absPath, "commit", "-qam", "count up to four");
      }
      topics.push((await createTopic(request, name, { projectPath: repo, worktreeId: id })).id);
    }
    const task = await request.post(`${API}/boards/${board}/tasks`, {
      data: { text: "Fix the export button", description, status: "todo" },
      headers: { "X-Topics-Action-Origin": "interface" },
    });
    expect(task.ok()).toBe(true);
    taskId = ((await task.json()) as { id: string }).id;
    expect((await request.post(`${API}/test/tasks/${taskId}/bind-topic`, { data: { topicId: topics[0] } })).ok()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    if (taskId) await deleteTask(request, board, taskId);
    for (const id of topics) await deleteTopic(request, id);
    for (const id of worktrees) await request.delete(`${API}/worktrees/${id}`).catch(() => {});
    removeTmpDir(repo);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, []);
    await resetProjectPanes(request, repo);
    await seedProjectPane(request, repo);
  });

  async function openCard(page: Page): Promise<Locator> {
    await page.goto(`/task/${taskId}`);
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer).toBeVisible({ timeout: 20_000 });
    return drawer;
  }

  function descriptionOf(page: Page) {
    const field = page.getByRole("textbox", { name: "Descrizione" });
    const edit = async () => {
      const drawer = page.getByTestId("task-detail-drawer");
      const section = drawer.getByTestId("task-section-desc");
      const body = drawer.getByTestId("task-desc-body");
      if (!(await shown(section, 2_000))) await drawer.getByTestId("task-details-toggle").click();
      await expect(section).toBeVisible();
      if (!(await shown(body, 1_000))) await section.click();
      await body.click();
    };
    return { field, edit };
  }

  test("the description of a card being rewritten", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
    const { field, edit } = descriptionOf(page);
    await openCard(page);
    await edit();
    const text = `${description} It happens only after a filter is`;
    await field.fill(text);
    await openCard(page);
    await edit();
    await shoot(page, "card-description", field, edit);
    await expect(field).toHaveValue(text);
  });

  test("a note on a line of the diff", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
    const panel = page.getByTestId("task-changes-panel");
    const field = panel.getByPlaceholder("Cosa non va in questa riga…");
    const openNote = async () => {
      const drawer = page.getByTestId("task-detail-drawer");
      if (!(await panel.isVisible())) {
        if (!(await drawer.getByTestId("task-delivery-panel").isVisible())) await drawer.getByTestId("task-delivery-toggle").click();
        await drawer.getByRole("button", { name: /^Modifiche/ }).click();
      }
      await panel.getByRole("button", { name: "Commenta count.txt:4", exact: true }).click();
    };
    await openCard(page);
    await openNote();
    const text = "This line is not needed, the list ends at";
    await field.fill(text);
    await openCard(page);
    await openNote();
    await shoot(page, "diff-note", field, openNote);
    await expect(field).toHaveValue(text);
  });

  test("the first message of a new topic in a worktree", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
    await seedProjectInnerChats(request, repo, topics);
    const field = page.getByRole("dialog").getByPlaceholder(/What do you want the agent to do first|Cosa deve fare per prima cosa/);
    const openDialog = async () => {
      const add = page.getByTestId(`worktree-new-topic-${worktrees[0]}`);
      // The project may still be loading: a single click on its toggle can fold it shut.
      await expect(async () => {
        if (!(await add.count())) await page.locator('[data-testid^="project-toggle-"]').first().click();
        await expect(add).toBeAttached({ timeout: 3_000 });
      }).toPass({ timeout: 30_000 });
      await add.locator("xpath=ancestor::*[@data-worktree-header]").hover();
      await add.click();
      await expect(page.getByRole("dialog")).toBeVisible();
    };
    await goToApp(page);
    await openDialog();
    const text = "Start from the export button, then look at";
    await field.fill(text);
    await page.reload();
    await openDialog();
    await shoot(page, "new-topic", field, openDialog);
    await expect(field).toHaveValue(text);
  });

  const write = async (request: APIRequestContext, data: { text?: string; description?: string }) =>
    expect((await request.patch(`${API}/boards/${board}/tasks/${taskId}`, { data, headers: { "X-Topics-Action-Origin": "interface" } })).ok()).toBe(true);
  const saved = async (request: APIRequestContext) =>
    (await (await request.get(`${API}/all-boards/tasks/${taskId}`)).json()) as { task: { text: string; description: string } };

  test("a description changed meanwhile: the warning, and its two answers", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TDRAFT-04" });
    const { field, edit } = descriptionOf(page);
    const warning = page.getByTestId("draft-conflict");
    const mine = `${description} Only on the`;
    const theirs = "The export button exports twice: the agent found a second listener.";
    /** Half a rewrite, and the agent's new description under it. */
    const collide = async () => {
      await write(request, { description });
      await openCard(page);
      await edit();
      await expect(field).toHaveValue(description);
      await expect(warning).toHaveCount(0);
      await field.fill(mine);
      await write(request, { description: theirs });
      await openCard(page);
      await edit();
      await expect(warning).toContainText(theirs);
      await expect(field).toHaveValue(mine);
    };

    await collide();
    await shoot(page, "draft-conflict", warning, edit);
    await page.setViewportSize(DESKTOP);
    if (!(await stays(warning))) await edit();
    await warning.getByRole("button", { name: "Usa quello nuovo" }).click();
    await expect(warning).toHaveCount(0);
    await expect(field).toHaveValue(theirs);

    await collide();
    await warning.getByRole("button", { name: "Tieni il mio" }).click();
    await expect(warning).toHaveCount(0);
    await expect(field).toHaveValue(mine);
    await field.blur();
    await expect.poll(async () => (await saved(request)).task.description).toBe(mine);
  });

  test("the title of a card opens with the saved one, or with the text a failed save left", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
    const title = "Fix the export button";
    await write(request, { text: title });
    const drawer = await openCard(page);
    // Not by its `title`: the tooltip takes the attribute away while the pointer rests there.
    const open = () => drawer.getByTestId("task-brief-header").locator("p.cursor-text").click();
    // The field takes the focus as it opens, and nothing else in the card has it.
    const field = drawer.locator("textarea:focus");
    await open();
    await expect(field).toHaveValue(title);
    await field.fill(`${title} on Sa`);
    await field.press("Escape");
    await expect(field).toHaveCount(0);
    await open();
    await expect(field).toHaveValue(title);

    let refusals = 0;
    await page.route(`**/tasks/${taskId}`, (route) => {
      if (route.request().method() !== "PATCH" || refusals) return route.fallback();
      refusals += 1;
      return route.fulfill({ ...json({ error: "refused" }), status: 500 });
    });
    await field.fill(`${title} on Safari`);
    await field.press("Enter");
    await expect.poll(() => refusals).toBe(1);
    await open();
    await expect(field).toHaveValue(`${title} on Safari`);
    await field.press("Enter");
    await expect.poll(async () => (await saved(request)).task.text).toBe(`${title} on Safari`);
    await open();
    await expect(field).toHaveValue(`${title} on Safari`);
  });
});

test("the system prompt in the chat settings", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
  const name = `Release notes ${Date.now()}`;
  const { id } = await createTopic(request, name);
  try {
    await resetPaneStore(request, [id]);
    const field = page.getByRole("textbox", { name: /^(System prompt|Istruzioni di sistema)$/ });
    const openSettings = async () => {
      if ((page.viewportSize()?.width ?? 0) < 768) {
        await page.goto(`/topic/${id}`);
        await openTabSheet(page, page.getByTestId("mobile-pane-title").first());
      } else {
        await page.locator('[role="main"]').getByText(name).first().dispatchEvent("contextmenu");
      }
      await page.locator("button").filter({ hasText: /^(Impostazioni della chat|Chat settings)$/ }).click();
      await expect(field).toBeEditable();
    };
    await goToApp(page);
    await openTopic(page, new RegExp(name));
    await openSettings();
    const text = "Write one line per change, and never";
    await field.fill(text);
    await page.reload();
    await openTopic(page, new RegExp(name));
    await openSettings();
    await shoot(page, "chat-settings", field, openSettings);
    await expect(field).toHaveValue(text);
  } finally {
    await deleteTopic(request, id);
  }
});

test("the address half typed in an empty browser tab", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
  const dir = canonicalTmpDir("e2e-draft-newtab");
  mkdirSync(dir, { recursive: true });
  const { id } = await createTopic(request, "Draft new tab", { projectPath: dir });
  try {
    await resetProjectPanes(request, dir);
    await seedProjectInnerPanes(request, dir, [{ id: "browser:draft-newtab", type: "browser", title: "Browser" }]);
    await resetPaneStore(request, []);
    await seedProjectPane(request, dir);
    const field = page.locator('[data-browser-pane="draft-newtab"]').getByTestId("browser-new-tab-input");
    const openTab = async () => {
      if (!(await field.isVisible())) await page.locator(`[data-pane-id="project:${encodeURIComponent(dir)}"]`).first().click({ timeout: 15_000 });
      await expect(field).toBeVisible({ timeout: 15_000 });
      // A fresh tab opens its own sheet over the page: a click on the field puts it away.
      if (await shown(page.getByTestId("tab-sheet"), 3_000)) await field.click();
      await expect(page.getByTestId("tab-sheet")).toHaveCount(0);
    };
    await goToApp(page);
    await openTab();
    const text = "how to sign a release on";
    await field.fill(text);
    await page.reload();
    await openTab();
    await shoot(page, "new-tab", field, openTab);
    await expect(field).toHaveValue(text);
  } finally {
    await deleteTopic(request, id);
    removeTmpDir(dir);
  }
});

test("an unsaved edit in the Files tab", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "WINDOW-08" });
  const project = await seedFileProject(request, "draft-shot");
  try {
    await resetPaneStore(request, []);
    await seedProjectPane(request, project.tmpDir);
    await request.put(`${API}/ui-state/${projectPanesKey(project.tmpDir)}`, {
      data: { nonChatPanes: [{ id: "files:drafts", type: "files", title: "Files" }], openChatTopicIds: [] },
    });
    const home = page.getByTestId("project-window");
    const editor = home.getByTestId("editor-tabs").locator(".cm-content");
    const openFile = async () => {
      if (!(await home.isVisible())) {
        await page.locator(`[data-pane-id="project:${encodeURIComponent(project.tmpDir)}"]`).first().click({ timeout: 15_000 });
      }
      await expect(home).toBeVisible({ timeout: 20_000 });
      // With a draft the file is already back as a tab; without one it has to be opened again.
      if (await shown(editor, 5_000)) return;
      await expect(home.getByTestId("editor-tabs").or(home.getByText("Select a file to view its content")).first()).toBeVisible();
      await home.getByTestId("file-tree").last().getByRole("treeitem", { name: /newfile\.txt/ }).click();
      await expect(editor).toBeVisible({ timeout: 10_000 });
    };
    await goToApp(page);
    await openFile();
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("A paragraph nobody saved yet, still");
    await expect(editor).toContainText("still");
    await page.reload();
    await openFile();
    await shoot(page, "editor", editor, openFile);
    await expect(editor).toContainText("A paragraph nobody saved yet, still");
  } finally {
    await cleanupFileProject(request, project);
  }
});

test("a file of secrets says it is not kept, and nothing of it is stored", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "WINDOW-08" });
  const project = await seedFileProject(request, "draft-secret");
  writeFileSync(`${project.tmpDir}/auth.json`, "{}\n");
  try {
    await resetPaneStore(request, []);
    await seedProjectPane(request, project.tmpDir);
    await request.put(`${API}/ui-state/${projectPanesKey(project.tmpDir)}`, {
      data: { nonChatPanes: [{ id: "files:drafts", type: "files", title: "Files" }], openChatTopicIds: [] },
    });
    const home = page.getByTestId("project-window");
    const editor = home.getByTestId("editor-tabs").locator(".cm-content");
    const notice = home.getByTestId("unsaved-notice");
    const typeSecret = async () => {
      if (!(await home.isVisible())) {
        await page.locator(`[data-pane-id="project:${encodeURIComponent(project.tmpDir)}"]`).first().click({ timeout: 15_000 });
      }
      await expect(home).toBeVisible({ timeout: 20_000 });
      if (!(await shown(editor, 3_000))) {
        await expect(home.getByTestId("editor-tabs").or(home.getByText("Select a file to view its content")).first()).toBeVisible();
        await home.getByTestId("file-tree").last().getByRole("treeitem", { name: /auth\.json/ }).click();
      }
      await editor.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("token nobody should keep");
    };
    await goToApp(page);
    await typeSecret();
    await expect(notice).toContainText(/may hold keys|può contenere chiavi/);
    expect(await page.evaluate(() => Object.values(localStorage).filter((v) => v.includes("nobody should keep")))).toEqual([]);
    await shoot(page, "secret-file", notice, typeSecret);
  } finally {
    await cleanupFileProject(request, project);
  }
});

test("the instructions of an agent's chat", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
  await resetPaneStore(request, []);
  const chat = {
    channel: "discord", chat: "100", account: "default", active: true, mention: false, senders: [], denied: [],
    hasSystem: true, system: "Answer in one line.", routed: false, twoAgents: false, followedBy: ["main"],
  };
  const agent = {
    id: "main", name: "Alpha", job: "", workspace: "/srv/alpha", persona: { "IDENTITY.md": "# Alpha", "SOUL.md": "" },
    accounts: [{ channel: "discord", account: "default", token: "store" }], chats: [chat], jobs: [], model: { engine: null, perChannel: {} },
  };
  await page.route("**/api/agent-config", (r) => r.fulfill(json({ health: { ok: true, text: "ok" }, issues: [], routes: [], agents: [agent] })));
  await page.route("**/api/agent-config/persona**", (r) => r.fulfill(json({ layers: [] })));
  const field = page.getByTestId("agent-chat-system");
  const openEditor = async () => {
    if (!(await page.getByTestId("agents-pane").isVisible())) {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
    }
    await expect(page.getByTestId("agents-pane")).toBeVisible({ timeout: 15_000 });
    await openAgentPage(page, "Alpha");
    await page.getByTestId("agent-detail-tab").getByRole("radio", { name: "Configura" }).click();
    // On a phone the sections and their content take turns.
    const back = page.getByTestId("agent-configure-back");
    if (await back.isVisible()) await back.click();
    await page.getByTestId("agent-configure-section").filter({ hasText: "Canali e persone" }).click();
    await page.getByTestId("channel-tree-chat").first().getByTestId("agent-chat-edit").click();
    await expect(field).toBeVisible();
  };
  await goToApp(page);
  await openEditor();
  const text = "Answer in one line. When the question is about a release,";
  await field.fill(text);
  await page.reload();
  await openEditor();
  await shoot(page, "agent-chat", field, openEditor);
  await expect(field).toHaveValue(text);
});

test("the note on an automation", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
  await resetPaneStore(request, []);
  const hub = await startFakeHub(undefined, { automations: true });
  try {
    await expect.poll(async () => {
      const snap = (await (await request.get(`${API}/hub-live`)).json()) as Record<string, { data?: { needsYou?: number } }>;
      return snap.automations?.data?.needsYou ?? -1;
    }, { timeout: 30_000 }).toBe(2);
    await page.route("**/api/cron/jobs**", (r) => r.fulfill(json({ jobs: [{ id: "job-docs", name: "Docs index", enabled: true, schedule: { kind: "every", everyMs: 3_600_000 } }] })));
    const pane = page.getByTestId("automations-pane");
    const field = page.getByTestId("automation-vote-text");
    const openNote = async () => {
      if (!(await shown(pane, 5_000))) {
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "automations" } })));
      }
      const detail = page.getByTestId("automation-detail");
      if (!(await detail.isVisible())) await pane.locator('[data-testid="automation-row"][data-key="cron:job-docs"]').click({ timeout: 20_000 });
      await detail.getByTestId("automation-vote-cambia").click();
      await expect(field).toBeVisible();
    };
    await goToApp(page);
    await openNote();
    const text = "Run it once a day, and skip";
    await field.fill(text);
    await page.reload();
    await openNote();
    await shoot(page, "automation-note", field, openNote);
    await expect(field).toHaveValue(text);
  } finally {
    await hub.close();
  }
});

test("the comment and the text of a card shared with a guest", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TDRAFT-01" });
  const dir = canonicalTmpDir("e2e-draft-guest");
  mkdirSync(dir, { recursive: true });
  const board = projectIdForPath(dir);
  const made = await request.post(`${API}/boards/${board}/tasks`, { data: { text: "Pick the photos for the home page", status: "todo" } });
  expect(made.ok()).toBe(true);
  const { id } = (await made.json()) as { id: string };
  try {
    const { cookie, deviceId } = await ospite(request, "guest-draft");
    const shared = await request.post(`${API}/auth/shares`, {
      data: { subjectType: "device", subjectId: deviceId, resourceType: "task", resourceId: id, level: "edit" },
    });
    expect(shared.ok()).toBe(true);
    const eq = cookie.indexOf("=");
    await page.context().addCookies([{ name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: E2E_TUNNEL_BASE }]);
    const text = page.getByTestId("guest-edit-text");
    const comment = page.getByTestId("guest-comment-input");
    const openEditor = async () => {
      await page.goto(E2E_TUNNEL_BASE, { waitUntil: "domcontentloaded" });
      await page.getByTestId("guest-edit-open").click({ timeout: 20_000 });
      await expect(text).toBeVisible();
    };
    await openEditor();
    await text.fill("Pick the photos for the home page and the");
    await comment.fill("The third one is too dark, maybe");
    await openEditor();
    await shoot(page, "guest-card", text, openEditor);
    await expect(text).toHaveValue("Pick the photos for the home page and the");
    await expect(comment).toHaveValue("The third one is too dark, maybe");
  } finally {
    await deleteTask(request, board, id);
    removeTmpDir(dir);
  }
});
