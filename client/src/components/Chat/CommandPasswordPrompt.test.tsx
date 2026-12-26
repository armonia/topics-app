/**
 * The field a `sudo` of a Run asks for, as markup: what it shows, that it is
 * masked, when it says the password was wrong, and that the run says where the
 * password is typed when this window is not the one that pressed Run. The
 * gestures (Enter, Esc, the real `sudo`) are `scripts/e2e-command-password.ts`.
 * @covers CHAT-RUN-06
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandPasswordPrompt } from './CommandPasswordPrompt';
import { CommandRunBlock } from './CommandRunBlock';
import { ToastProvider } from '../Shared/Toast';
import type { CommandRunInfo, PasswordPrompt } from '../../lib/api';

const PROMPT: PasswordPrompt = { id: 'q1', user: 'ada', host: 'studio', command: 'sudo id', attempt: 1, phase: 'asking' };
const RUN: CommandRunInfo = {
  runId: 'r1', blockKey: 0, command: 'sudo id', cwd: '/tmp', status: 'running', exitCode: null,
  startedAt: '2026-01-01T00:00:00Z', endedAt: null, output: null, droppedLines: 0,
};

const field = (prompt: PasswordPrompt) =>
  renderToStaticMarkup(createElement(CommandPasswordPrompt, { prompt, sessionKey: 's', runId: 'r1', onAnswered: () => {} }));
const block = (run: Partial<CommandRunInfo>) =>
  renderToStaticMarkup(createElement(ToastProvider, null,
    createElement(CommandRunBlock, { run: { ...RUN, ...run }, sessionKey: 's', messageId: 'm', onRerun: () => {}, onOpenTerminal: () => {} })));

describe('The password of a run', () => {
  test('who asks, the line of the sudo, a masked field nothing remembers', () => {
    const html = field(PROMPT);
    expect(html).toContain('ada');
    expect(html).toContain('studio');
    expect(html).toContain('sudo id');
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="off"');
    expect(html).not.toMatch(/Wrong password|Password sbagliata/);
  });

  test('a second question says the password was wrong', () => {
    expect(field({ ...PROMPT, attempt: 2 })).toMatch(/Wrong password|Password sbagliata/);
    expect(field({ ...PROMPT, attempt: 2, phase: 'checking' })).not.toMatch(/Wrong password|Password sbagliata/);
  });

  test('the run draws the field only when the server sent this window the question', () => {
    expect(block({ password: PROMPT })).toContain('data-testid="command-run-password"');
    const elsewhere = block({ waitingPassword: true });
    expect(elsewhere).not.toContain('data-testid="command-run-password"');
    expect(elsewhere).toContain('data-testid="command-run-password-elsewhere"');
    expect(block({})).not.toContain('command-run-password');
  });

  test('refused on the field and refused on the Mac read differently; where it cannot be asked, it says so', () => {
    const over = { status: 'cancelled' as const, endedAt: '2026-01-01T00:00:01Z', output: '' };
    expect(block(over)).toMatch(/no password entered|password non inserita/);
    expect(block({ ...over, exitCode: 77 })).not.toMatch(/no password entered|password non inserita/);
    expect(block({ waitingMac: true })).toMatch(/on the Mac|sul Mac/);
    expect(block({ status: 'error', exitCode: 1, output: '', passwordUnavailable: true })).toContain('command-run-password-unavailable');
  });
});
