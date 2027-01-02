/**
 * General Auto, manual overrides and readable resolved task models.
 * Catalogs are fixtures; no login or model invocation is performed.
 * @covers MP-TASK-01 MP-TASK-03 MP-TASK-04 MP-TASK-05 MP-TASK-06 MP-TASK-07 MSEL-01
 */
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import type { ProvidersSnapshot } from '../../shared/types';
import { projectIdForPath } from '../../shared/board';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectInnerPanes, seedProjectPane } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { openThisBoard } from './helpers/open-this-board';
import { closeBoardSheet, openBoardSettings } from './helpers/board-sheet';
import { clickModel, modelDoor } from './helpers/chat-work';

hermetic(test);
const projectPath = canonicalTmpDir('e2e-task-model-labels');
const projectId = projectIdForPath(projectPath);
const projectName = projectPath.split('/').pop()!;

async function mockModels(page: Page) {
  const fetchedAt = new Date().toISOString();
  const snapshot: ProvidersSnapshot = {
    generatedAt: new Date().toISOString(), defaultProvider: 'topics',
    providers: [
      { name: 'topics', label: 'Topics', status: 'ready', isDefault: true, models: ['claude-opus-5'], capabilities: ['coding-tasks'], requirements: [], fetchedAt },
      { name: 'codex', label: 'Codex', status: 'ready', isDefault: false, models: ['gpt-5.5'], capabilities: ['coding-tasks'], requirements: [], fetchedAt },
      { name: 'openai', label: 'OpenAI', status: 'ready', isDefault: false, models: ['gpt-api-only'], capabilities: ['streaming'], requirements: [], fetchedAt },
    ],
  };
  await page.route('**/api/providers/snapshot', (route) => route.fulfill({ json: snapshot }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => socket.send(typeof message === 'string' && message.includes('"providers:snapshot"')
      ? JSON.stringify({ type: 'providers:snapshot', snapshot }) : message));
    socket.onMessage((message) => server.send(message));
  });
}

async function openProjectBoard(page: Page) {
  const row = page.getByTestId(`project-toggle-${projectName}`);
  if (!await row.isVisible()) await page.getByRole('button', { name: 'Mostra o nascondi la colonna' }).click();
  await row.click();
  const projectWindow = page.locator(`[data-testid="project-window"][data-project-path="${projectPath}"]`);
  const opened = await projectWindow.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true).catch(() => false);
  if (!opened) {
    if (!await row.isVisible()) await page.getByRole('button', { name: 'Mostra o nascondi la colonna' }).click();
    await row.click();
  }
  await expect(projectWindow).toBeVisible();
  const trigger = projectWindow.locator('[data-testid="new-tab-button"]:visible').last();
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();
  const item = page.getByTestId('new-tab-create-kanban');
  // The entry is MISSING, not slow, when the project already holds a kanban
  // pane: Board is a singleton and `availableTypesForGroup` drops the types
  // already open in the group. Waiting longer here never produced it, which is
  // why the caller clears the persisted layout instead.
  await item.waitFor({ state: 'visible', timeout: 5_000 });
  await item.click();
  await expect(projectWindow.getByTestId('kanban-board')).toBeVisible();
}

for (const device of [
  { name: 'desktop', locale: 'en', viewport: { width: 1280, height: 850 }, hasTouch: false },
  { name: 'phone', locale: 'it', viewport: { width: 390, height: 844 }, hasTouch: true },
]) {
  test.describe(`Task model · ${device.name}`, () => {
    test.use({ viewport: device.viewport, hasTouch: device.hasTouch });
    test('Auto spans coding providers, explicit models persist, assigned labels remain readable', async ({ page, request }, testInfo) => {
      mkdirSync(projectPath, { recursive: true });
      const topic = await createTopic(request, `Model labels ${device.name}`);
      const chatTopic = await createTopic(request, `Model chat ${device.name}`);
      const response = await request.post(`/api/boards/${projectId}/tasks`, { data: { text: `Model labels ${device.name}`, status: 'backlog' } });
      expect(response.ok()).toBe(true);
      const task = await response.json();
      const taskUrl = `/api/boards/${projectId}/tasks/${task.id}`;
      let longTaskId: string | undefined;
      let routedTaskId: string | undefined;
      try {
        await resetPaneStore(request, []);
        // `projectPath` is module-level, so the desktop run and the phone run
        // share ONE project, and the desktop run leaves its Board tab behind in
        // `topics-project-panes-<hash>` (projectLayoutSync persists the active
        // tab and union-adds it back on the next hydrate). The phone run then
        // opens a project window that already has a Board, and since Board is a
        // singleton `availableTypesForGroup` stops offering it: the add menu is
        // open and simply has no entry to click. The flake was only a race on
        // WHETHER the desktop page flushed before it closed, so seed the same
        // leftover here and make the state deterministic for both runs instead
        // of waiting for the retry to hand us a clean project.
        await seedProjectInnerPanes(request, projectPath, [
          { id: 'kanban:leftover-from-a-previous-run', type: 'kanban', title: 'Board' },
        ]);
        await resetProjectPanes(request, projectPath);
        await seedProjectPane(request, projectPath);
        await request.put('/api/ui-state/settings', { data: { language: device.locale } });
        await page.addInitScript((language) => localStorage.setItem('app-settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('app-settings') ?? '{}'), language })), device.locale);
        await mockModels(page);
        await page.goto(`/task/${task.id}`);
        const drawer = page.getByTestId('task-detail-drawer');
        const details = drawer.getByTestId('task-details-toggle');
        await details.click();
        const chip = drawer.getByTestId('task-model-chip');
        // One closed format (revision 2026-10-04 §3.8): Automatic says who decides.
        await expect(chip).toHaveAttribute('title', /Automatico · segue la board|Automatic · follows the board/);
        await chip.click();
        // MSEL-01: the drawer opens the one selector, compact, card scope.
        const panel = page.getByTestId('model-selector-panel');
        await expect(panel).toHaveAttribute('data-variant', 'compact');
        await expect(panel).toHaveAttribute('data-scope', 'task');
        await expect(panel.getByTestId('model-row-automatic')).toContainText(/Automatico · segue la board|Automatic · follows the board/);
        // AICTRL-01: Topics is the band above the list, never a row; the API
        // chat connection is no coding engine.
        await expect(panel.locator('[data-provider="topics"]')).toHaveCount(0);
        await expect(panel.locator('[data-model="gpt-api-only"]')).toHaveCount(0);
        // One panel: the Codex row is there without opening an engine first,
        // and the keyboard reaches it from the search (MP-TASK-07).
        const codexModel = panel.locator('[data-testid="model-row"][data-model="gpt-5.5"][data-provider="codex"]');
        await expect(codexModel).toBeVisible();
        await codexModel.focus();
        await expect(codexModel).toBeFocused();
        await codexModel.press('Enter');
        await expect(chip).toHaveText(/GPT-5\.5.*Codex/);
        await expect.poll(async () => (await (await request.get(taskUrl)).json()).task.model).toBe('codex:gpt-5.5');
        await chip.click();
        await page.getByTestId('model-selector-panel').getByTestId('model-row-automatic').click();
        await expect.poll(async () => (await (await request.get(taskUrl)).json()).task.model).toBeNull();

        // The dispatcher persists the chosen model before assignment. Seed the
        // same state through the test binding endpoint without running an agent.
        expect((await request.patch(taskUrl, { data: { model: 'gpt-5.5' } })).ok()).toBe(true);
        expect((await request.post(`/api/test/tasks/${task.id}/bind-topic`, { data: { topicId: topic.id } })).ok()).toBe(true);
        await page.reload();
        await details.click();
        await expect(chip.locator('span.truncate')).toHaveText('GPT-5.5 · via Codex');
        // Details never shows "auto" for an unknown tier: that label lives only next to input fields (card 067a1f5b).
        await expect(chip.getByTestId('task-effort-badge').filter({ hasText: /^auto$/i })).toHaveCount(0);
        await expect(chip).toHaveAttribute('aria-disabled', 'true');
        await expect(chip).toHaveAttribute('title', /GPT-5\.5/);
        await chip.click({ force: true });
        await expect(page.locator('[data-testid="model-row"][data-model="gpt-5.5"]')).toHaveCount(0);
        const metrics = await chip.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const parent = element.parentElement!.getBoundingClientRect();
          return { left: box.left, right: box.right, parentLeft: parent.left, parentRight: parent.right };
        });
        expect(metrics.left).toBeGreaterThanOrEqual(metrics.parentLeft - 1);
        expect(metrics.right).toBeLessThanOrEqual(metrics.parentRight + 1);
        await page.screenshot({ path: testInfo.outputPath('resolved-task-model.png') });
        await drawer.getByRole('button', { name: /Close the task detail|Chiudi il dettaglio del task/ }).click();
        await expect(drawer).toBeHidden();

        const composer = page.locator('[data-testid="board-task-composer"]:visible');
        await composer.getByRole('textbox').click();
        const composerModel = composer.getByTestId('composer-model-chip');
        await expect(composerModel).toBeVisible();
        await composerModel.scrollIntoViewIfNeeded();
        await composerModel.click();
        // The card composer: the same panel as the drawer (MSEL-01).
        await expect(page.getByTestId('model-selector-panel')).toHaveAttribute('data-variant', 'compact');
        await expect(page.locator('[data-testid="model-selector-panel"] [data-provider="topics"]')).toHaveCount(0); // AICTRL-01
        await expect(page.locator('[data-testid="model-row"][data-provider="codex"]').first()).toBeVisible();
        await expect(page.locator('[data-testid="model-selector-panel"] [data-provider="openai"]')).toHaveCount(0);
        await page.keyboard.press('Escape');

        await openProjectBoard(page);
        const projectWindow = page.locator(`[data-testid="project-window"][data-project-path="${projectPath}"]`);
        await expect(projectWindow).toBeVisible();
        const settingsButton = page.getByRole('button', { name: /Auto-dispatch settings|Impostazioni avvio automatico/ });
        await openBoardSettings(page);
        await expect(settingsButton).toHaveAttribute('aria-expanded', 'true');
        // The per-board rows (the model among them) sit under «This board», closed by default.
        await openThisBoard(page);
        const projectModel = page.getByTestId('board-model-selector');
        await expect(projectModel).toBeVisible();
        await projectModel.scrollIntoViewIfNeeded();
        await projectModel.click();
        // The board default: the full variant, descriptions included (MSEL-01).
        await expect(page.getByTestId('model-selector-panel')).toHaveAttribute('data-variant', 'full');
        await expect(page.locator('[data-testid="model-selector-panel"] [data-provider="topics"]')).toHaveCount(0); // AICTRL-01
        await expect(page.locator('[data-testid="model-row"][data-provider="codex"]').first()).toBeVisible();
        await expect(page.locator('[data-testid="model-selector-panel"] [data-provider="openai"]')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('board-model-popover')).toBeHidden();
        if (device.hasTouch) {
          const settingsScrim = page.locator('div.fixed.inset-0.bg-scrim:visible').last();
          await settingsScrim.click({ position: { x: 8, y: 8 } });
          // Outside both: the sheet the settings were opened from closes with them.
          await expect(page.getByTestId('board-filters-sheet')).toHaveCount(0);
        } else {
          // The gear is a row of the bar's sheet: with «This board» open the panel is taller than the room on
          // either side of it, and slides over it to stay whole in the window (`placePanel`). Escape closes it.
          await page.keyboard.press('Escape');
          await expect(page.getByTestId('board-settings-menu')).toHaveCount(0);
          await expect(settingsButton).toHaveAttribute('aria-expanded', 'false');
          await closeBoardSheet(page);
        }
        await expect(page.getByTestId('board-settings-panel')).toBeHidden();

        const card = projectWindow.locator(`[data-task-card="${task.id}"]`);
        await expect(card.getByTestId('card-foot')).toContainText('GPT-5.5');
        const longModel = 'codex:project-model-with-a-long-release-identifier-2026';
        const longResponse = await request.post(`/api/boards/${projectId}/tasks`, {
          data: { text: `Long model ${device.name}`, status: 'backlog', model: longModel },
        });
        expect(longResponse.ok()).toBe(true);
        longTaskId = (await longResponse.json()).id;
        const longCard = projectWindow.locator(`[data-task-card="${longTaskId}"]`);
        const longLabel = 'Project Model With A Long Release Identifier 2026';
        const longChip = longCard.getByTestId('card-foot').getByText(`${longLabel} · via Codex`, { exact: true });
        await expect(longChip).toBeVisible();
        expect(await longChip.evaluate((element) => element.getBoundingClientRect().width
          <= element.parentElement!.getBoundingClientRect().width + 1)).toBe(true);
        // Not CUT, not only inside its box: a truncated label keeps its full text
        // and overflows its own box (scrollWidth > clientWidth); a wrapped one fits.
        expect(await longChip.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath('resolved-card-model.png') });
        // MSEL-01, variant `chip`: a card whose choice runs through Topics says so.
        // The id is the current Opus on purpose: the server refuses a retired
        // generation (MP-TASK-03), and the bench's Claude catalog is the CLI's
        // own shortlist, whose newest Opus is this one.
        const routedResponse = await request.post(`/api/boards/${projectId}/tasks`, {
          data: { text: `Routed model ${device.name}`, status: 'backlog', model: 'claude-code:claude-opus-5', topicsRouting: true },
        });
        expect(routedResponse.ok()).toBe(true);
        routedTaskId = (await routedResponse.json()).id;
        const routedCard = projectWindow.locator(`[data-task-card="${routedTaskId}"]`);
        await expect(routedCard.getByTestId('card-foot')).toContainText('Opus 5 · via Topics');
        await expect(card.getByTestId('card-foot')).not.toContainText('via Topics');

        await page.goto(`/topic/${chatTopic.id}`);
        await expect(page.getByTestId('chat-message-input')).toBeVisible();
        const chatPicker = page.getByTestId('session-profile-pill').last();
        await expect(modelDoor(page)).toBeVisible();
        await clickModel(page);
        const chatPopover = page.getByTestId('session-profile-panel');
        const codexRow = chatPopover.locator('[data-testid="model-row"][data-model="gpt-5.5"]');
        await codexRow.click();
        await expect(chatPicker).toHaveAttribute('data-model', 'gpt-5.5');
        await clickModel(page);
        await expect(codexRow).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Escape');
      } finally {
        if (longTaskId) await deleteTask(request, projectId, longTaskId);
        if (routedTaskId) await deleteTask(request, projectId, routedTaskId);
        await deleteTask(request, projectId, task.id);
        await deleteTopic(request, chatTopic.id);
        await deleteTopic(request, topic.id);
        removeTmpDir(projectPath);
      }
    });
  });
}
