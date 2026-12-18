/**
 * The card model picker with free-router: the free models carry the router's
 * name, and the note under them says today's free tokens and what is left.
 * Catalogs and usage are fixtures; no model is called.
 * @covers FREE-01
 */
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import type { ProvidersSnapshot } from '../../shared/types';
import { projectIdForPath } from '../../shared/board';
import { hermetic } from './fixtures/hermetic';
import { deleteTask, resetPaneStore } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';

hermetic(test);
const projectPath = canonicalTmpDir('e2e-free-models-picker');
const projectId = projectIdForPath(projectPath);

async function mockFree(page: Page) {
  const fetchedAt = new Date().toISOString();
  const snapshot: ProvidersSnapshot = {
    generatedAt: fetchedAt, defaultProvider: 'topics',
    providers: [
      { name: 'topics', label: 'Topics', status: 'ready', isDefault: true, models: ['claude-opus-5'], capabilities: ['coding-tasks'], requirements: [], fetchedAt },
      { name: 'jcode', label: 'jcode', status: 'ready', isDefault: false, models: ['free-auto', 'claude-opus-5'], capabilities: ['coding-tasks', 'tools'], requirements: [], fetchedAt },
    ],
  };
  await page.route('**/api/providers/snapshot', (route) => route.fulfill({ json: snapshot }));
  await page.route('**/api/providers/endpoints/free-router/usage', (route) => route.fulfill({ json: { ok: true, usage: {
    day: '2026-12-07', total_tokens: 48_210,
    channels: [
      { id: 'groq-qwen3.8-27b', requests: 12, tokens: 41_900, estimated: 0, cap: { unit: 'tokens', limit: 200_000, period: 'day' }, remaining: 158_100, benched: null },
      { id: 'gemini-3.8-flash', requests: 4, tokens: 6_310, estimated: 0, cap: { unit: 'requests', limit: 20, period: 'day' }, remaining: 16, benched: null },
      { id: 'gemini-3.5-flash-lite', requests: 0, tokens: 0, estimated: 0, cap: { unit: 'requests', limit: 500, period: 'day' }, remaining: 500, benched: '429' },
    ],
  } } }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => socket.send(typeof message === 'string' && message.includes('"providers:snapshot"')
      ? JSON.stringify({ type: 'providers:snapshot', snapshot }) : message));
    socket.onMessage((message) => server.send(message));
  });
}

test.use({ viewport: { width: 1280, height: 850 } });

test('the card picker names the free model and shows today\'s free tokens', async ({ page, request }, testInfo) => {
  mkdirSync(projectPath, { recursive: true });
  const response = await request.post(`/api/boards/${projectId}/tasks`, { data: { text: 'Tradurre le stringhe del README', status: 'todo' } });
  expect(response.ok()).toBe(true);
  const task = await response.json();
  try {
    await resetPaneStore(request, []);
    await request.put('/api/ui-state/settings', { data: { language: 'it' } });
    await page.addInitScript(() => localStorage.setItem('app-settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('app-settings') ?? '{}'), language: 'it' })));
    await mockFree(page);
    await page.goto(`/task/${task.id}`);
    const drawer = page.getByTestId('task-detail-drawer');
    await drawer.getByTestId('task-details-toggle').click();
    await drawer.getByTestId('task-model-chip').click();
    const panel = page.getByTestId('model-selector-panel');
    await expect(panel).toContainText('free-router · auto');
    const note = panel.getByTestId('free-usage-picker');
    await expect(note).toContainText('48.210');
    await expect(note.getByTestId('free-usage-row')).toHaveCount(3);
    await panel.screenshot({ path: testInfo.outputPath('free-picker.png') });
    // Visual proof for check-design-system (openspec/changes/free-models/visual-proof.json).
    for (const width of [375, 768, 1440, 3440]) {
      // A resize can close the popover (the phone layout swaps it for a sheet): reopen it at each width.
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/task/${task.id}`);
      await drawer.getByTestId('task-details-toggle').click();
      await drawer.getByTestId('task-model-chip').click();
      await expect(panel.getByTestId('free-usage-picker')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`review-${width}.jpg`), type: 'jpeg', quality: 70 });
    }
  } finally {
    await deleteTask(request, projectId, task.id).catch(() => {});
    removeTmpDir(projectPath);
  }
});
