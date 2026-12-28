/**
 * What the phone shows before its passkey signs a command (CHAT-RUN-06): all of
 * it, or no button at all. The signature and its checks are
 * `server-rs/tests/admin_mac.rs` and `admin_mac_service.rs`.
 * @covers CHAT-RUN-06
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandRunBlock } from './CommandRunBlock';
import { ToastProvider } from '../Shared/Toast';
import { adminChallengeText } from '../../lib/shell/passkey';
import type { CommandRunInfo } from '../../lib/api';

const COMMAND = 'sudo launchctl kickstart -k system/com.example.service';
const CONFIRM = { nonce: '00ff', command: COMMAND, cwd: '/Users/ada/project', credentialIds: ['abc'], expiresInMs: 60_000 };
const RUN: CommandRunInfo = {
  runId: 'r1', blockKey: 0, command: COMMAND, cwd: '/Users/ada/project', status: 'running', exitCode: null,
  startedAt: '2026-01-01T00:00:00Z', endedAt: null, output: null, droppedLines: 0,
};
const block = (run: Partial<CommandRunInfo>) =>
  renderToStaticMarkup(createElement(ToastProvider, null,
    createElement(CommandRunBlock, { run: { ...RUN, ...run }, sessionKey: 's', messageId: 'm', onRerun: () => {}, onOpenTerminal: () => {} })));

describe('The confirmation from a phone', () => {
  test('the whole command, its folder and the two answers', () => {
    const html = block({ confirm: CONFIRM });
    expect(html).toContain('data-testid="command-run-confirm"');
    expect(html).toContain(COMMAND);
    expect(html).toContain(CONFIRM.cwd);
    expect(html).toContain('data-testid="command-run-confirm-sign"');
    expect(html).toContain('data-testid="command-run-confirm-cancel"');
    expect(html).toMatch(/Waiting for your confirmation|Aspetta la tua conferma/);
  });

  test('what cannot all be seen, or is not the command of this block, is not offered', () => {
    for (const confirm of [
      { ...CONFIRM, command: `${COMMAND} && rm -rf /` },
      { ...CONFIRM, command: COMMAND.replace('k', '\u212a') },
      { ...CONFIRM, cwd: '/tmp/\u202eevil' },
    ]) {
      const html = block({ confirm, ...(confirm.command.includes('\u212a') ? { command: confirm.command } : {}) });
      expect(html).not.toContain('data-testid="command-run-confirm-sign"');
      expect(html).toContain('data-testid="command-run-confirm-cancel"');
    }
  });

  test('another window only sees that it waits', () => {
    const html = block({ waitingPhone: true });
    expect(html).not.toContain('data-testid="command-run-confirm"');
    expect(html).toMatch(/Waiting for your confirmation|Aspetta la tua conferma/);
  });

  // The server and the Mac service build the same text: see `admin_challenge`.
  test('what is signed: the nonce, the folder and the command to the character', () => {
    expect(adminChallengeText(CONFIRM)).toBe(`topics-admin-run\nv1\n00ff\n/Users/ada/project\n${COMMAND}`);
  });
});
