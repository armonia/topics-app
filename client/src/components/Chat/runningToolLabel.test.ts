/**
 * @covers USAGE-20
 */
import { describe, expect, test } from 'bun:test';
import { runningToolLabel } from './runningToolLabel';
import { t } from '../../lib/i18n';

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
  test('null when nothing is running', () => {
    expect(runningToolLabel({ toolCalls: [{ id: '1', name: 'Read', args: {}, status: 'success' }] } as never, tr)).toBeNull();
  });
});
