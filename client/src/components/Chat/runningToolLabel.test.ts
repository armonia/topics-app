/**
 * @covers USAGE-20, CHAT-NTOOL-10
 */
import { describe, expect, test } from 'bun:test';
import { runningToolLabel } from './runningToolLabel';

describe('runningToolLabel', () => {
  test('says what the last running command does', () => {
    const msg = {
      blocks: [
        { kind: 'tool', toolCall: { id: '1', name: 'Read', args: {}, status: 'success' } },
        { kind: 'tool', toolCall: { id: '2', name: 'Bash', args: { command: 'bun   test' }, status: 'running' } },
      ],
    } as never;
    expect(runningToolLabel(msg)).toEqual({ text: 'Lancia i test', said: true });
  });
  test('a command nothing can be said about, and any other tool, keep the name and argument', () => {
    const of = (name: string, args: Record<string, string>) => runningToolLabel({ toolCalls: [{ id: '1', name, args, status: 'running' }] } as never);
    expect(of('Bash', { command: 'frobnicate  now' })).toEqual({ text: 'Bash frobnicate now', said: false });
    expect(of('Read', { file_path: '/a.ts' })).toEqual({ text: 'Read /a.ts', said: false });
  });
  test('a queued call is not what is running', () => {
    const msg = {
      toolCalls: [
        { id: '1', name: 'bash', args: { command: 'sleep 8' }, status: 'running' },
        { id: '2', name: 'bash', args: { command: 'echo second' }, status: 'pending' },
      ],
    } as never;
    expect(runningToolLabel(msg)).toEqual({ text: 'Aspetta 8 s', said: true });
    expect(runningToolLabel({ toolCalls: [{ id: '2', name: 'bash', args: {}, status: 'pending' }] } as never)).toBeNull();
  });
  test('null when nothing is running', () => {
    expect(runningToolLabel({ toolCalls: [{ id: '1', name: 'Read', args: {}, status: 'success' }] } as never)).toBeNull();
  });
});
