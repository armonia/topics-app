/**
 * @covers USAGE-20, CHAT-NTOOL-10
 */
import { describe, expect, test } from 'bun:test';
import { runningToolLabel } from './runningToolLabel';
import { t } from '../../lib/i18n';
import { loadToolWords } from '../../lib/toolWords';

await loadToolWords();

const tr = (key: string, vars?: Record<string, string>) => t(key, 'it', vars);

describe('runningToolLabel', () => {
  test('says what the last tool still running does, never its name', () => {
    const msg = {
      blocks: [
        { kind: 'tool', toolCall: { id: '1', name: 'Read', args: {}, status: 'success' } },
        { kind: 'tool', toolCall: { id: '2', name: 'Bash', args: { command: 'bun   test' }, status: 'running' } },
      ],
    } as never;
    expect(runningToolLabel(msg, tr)).toBe('Lancia i test');
  });
  test('a tool of Topics reads as its action', () => {
    const steps = [{ content: 'Leggere il codice', status: 'completed' }, { content: 'Righe della colonna', status: 'in_progress' }];
    expect(runningToolLabel({ toolCalls: [{ id: '1', name: 'update_goal_steps', args: { steps }, status: 'running' }] } as never, tr)).toBe('Aggiorna il piano: Righe della colonna');
  });
  test('a queued call is not what is running', () => {
    const msg = {
      toolCalls: [
        { id: '1', name: 'bash', args: { command: 'sleep 8' }, status: 'running' },
        { id: '2', name: 'bash', args: { command: 'echo second' }, status: 'pending' },
      ],
    } as never;
    expect(runningToolLabel(msg, tr)).toBe('Aspetta un momento');
    expect(runningToolLabel({ toolCalls: [{ id: '2', name: 'bash', args: {}, status: 'pending' }] } as never, tr)).toBeNull();
  });
  test('null when nothing is running', () => {
    expect(runningToolLabel({ toolCalls: [{ id: '1', name: 'Read', args: {}, status: 'success' }] } as never, tr)).toBeNull();
  });
});
