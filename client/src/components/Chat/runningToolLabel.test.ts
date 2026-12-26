/**
 * @covers USAGE-20, CHAT-NTOOL-10
 */
import { describe, expect, test } from 'bun:test';
import { runningToolLabel } from './runningToolLabel';

describe('runningToolLabel', () => {
  test('names the last tool still running, with its command', () => {
    const msg = {
      blocks: [
        { kind: 'tool', toolCall: { id: '1', name: 'Read', args: {}, status: 'success' } },
        { kind: 'tool', toolCall: { id: '2', name: 'Bash', args: { command: 'bun   test' }, status: 'running' } },
      ],
    } as never;
    expect(runningToolLabel(msg)).toBe('Bash bun test');
  });
  test('a queued call is not what is running', () => {
    const msg = {
      toolCalls: [
        { id: '1', name: 'bash', args: { command: 'sleep 8' }, status: 'running' },
        { id: '2', name: 'bash', args: { command: 'echo second' }, status: 'pending' },
      ],
    } as never;
    expect(runningToolLabel(msg)).toBe('bash sleep 8');
    expect(runningToolLabel({ toolCalls: [{ id: '2', name: 'bash', args: {}, status: 'pending' }] } as never)).toBeNull();
  });
  test('null when nothing is running', () => {
    expect(runningToolLabel({ toolCalls: [{ id: '1', name: 'Read', args: {}, status: 'success' }] } as never)).toBeNull();
  });
});
