/**
 * THE ROW OF A COMMAND STILL RUNNING SHOWS ITS LAST EIGHT LINES.
 *
 * Tool UX review of 23/09, finding 7: a `bash` at p90 lasts 65-115 s and its
 * row showed a spinner and the command, nothing else. Where a partial DID
 * arrive as `stream:tool_update` it was written into `result`, but a row with
 * a typed `shell` detail and no `output` ignored it, because
 * `resolveToolDetail` answers with that detail first: the card got
 * `output = undefined` for as long as the command ran.
 *
 * The cut is pure so it can be measured here: eight lines, a `\r` progress bar
 * counted as its last redraw, and whether anything was left above. Which rows
 * get a tail at all is decided here too, because in the window you sent from
 * the row has no typed detail and the derived one already carries the partial
 * as its output. The last block renders the row itself: the cut and the card
 * can each be right while the row never hands the partial to the card.
 * @covers CHAT-TOOL-08
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { liveShellTail, runningShellOutput } from './runningShellTail';
import { ToolCallRow } from './ToolCallRow';
import type { ToolCall } from '../../types';

const twentyLines = Array.from({ length: 20 }, (_, i) => `r${i + 1}`).join('\n');

function bashRow(over: Partial<ToolCall>): ToolCall {
  return {
    id: 'tu_bash',
    name: 'Bash',
    args: { command: 'bun test' },
    status: 'running',
    detail: { type: 'shell', command: 'bun test' },
    ...over,
  };
}

describe('the tail of a running shell row', () => {
  test('twenty lines, eight are shown, and it says there is more above', () => {
    const tail = liveShellTail(runningShellOutput(bashRow({ result: twentyLines }))!);
    expect(tail.lines).toEqual(['r13', 'r14', 'r15', 'r16', 'r17', 'r18', 'r19', 'r20']);
    expect(tail.hiddenAbove).toBe(true);
  });

  test('a progress bar is one line: its last redraw', () => {
    expect(liveShellTail('fetching\n 10%\r 50%\r100%\ndone').lines).toEqual(['fetching', '100%', 'done']);
  });

  test('a short output hides nothing, and the final newline is not a line', () => {
    expect(liveShellTail('a\nb\n')).toEqual({ lines: ['a', 'b'], hiddenAbove: false });
  });

  test('a line ended by CRLF keeps its text instead of turning blank', () => {
    expect(liveShellTail('a\r\nb\r\n').lines).toEqual(['a', 'b']);
  });
});

describe('which rows get a tail', () => {
  test('the window you sent from: no typed detail, the partial is still a tail', () => {
    expect(runningShellOutput(bashRow({ detail: undefined, result: 'r1' }))).toBe('r1');
  });

  test('a closed row, a typed final output or an empty partial get none', () => {
    expect(runningShellOutput(bashRow({ status: 'success', result: twentyLines }))).toBeUndefined();
    expect(runningShellOutput(bashRow({ detail: { type: 'shell', command: 'bun test', output: 'final' }, result: 'r1' }))).toBeUndefined();
    expect(runningShellOutput(bashRow({ result: '' }))).toBeUndefined();
  });
});

describe('a command with nothing to show says what is happening', () => {
  const words = (over: Partial<ToolCall>) => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: bashRow({ name: 'bash', ...over }), sessionKey: 'sk', highlighted: true }));
    return { html, phase: /data-testid="shell-silent-status" data-phase="(\w+)"/.exec(html)?.[1] };
  };

  // @covers CHAT-TOOL-13
  test('running and silent: in words from the first frame, with or without a start time', () => {
    expect(words({}).html).toContain('>Non ha ancora scritto niente<');
    expect(words({ startedAt: 1 }).html).not.toContain('Sta girando');
    expect(words({ startedAt: 1 }).phase).toBe('silent');
    // Of an engine that may hold the output back to the end, only what is known.
    expect(words({ name: 'Bash' }).html).toContain('L&#x27;uscita non è ancora arrivata');
    expect(words({ status: 'pending' }).phase).toBe('queued');
  });

  // @covers CHAT-TOOL-16
  test('held by Topics: the words, under what it had printed, and never the line that carries them', () => {
    const line = words({ result: '[topics: queued since 5]' });
    expect(line.phase).toBe('line');
    const frozen = words({ detail: undefined, result: 'r1\n[topics: frozen since 5]' });
    expect(frozen.phase).toBe('frozen');
    expect(frozen.html).toContain('>r1<');
    for (const { html } of [line, frozen]) expect(html).not.toContain('[topics:');
  });

  // @covers CHAT-TOOL-17
  test('still being written: no empty prompt, no «running», on either engine', () => {
    for (const status of ['pending', 'running'] as const) {
      const empty = words({ status, args: {}, detail: { type: 'shell', command: '' } });
      expect(empty.html).toContain('$ sta scrivendo il comando…');
      expect(empty.phase).toBeUndefined();
      const half = words({ status, inputStreaming: true, detail: { type: 'shell', command: 'bun te' } });
      expect(half.html).toContain('data-phase="writing"');
      expect(half.phase).toBeUndefined();
    }
  });
});

describe('a call that is not a shell', () => {
  // @covers CHAT-TOOL-18
  test('shows its partial while it runs, once, and not after', () => {
    const paint = (over: Partial<ToolCall>) => renderToStaticMarkup(createElement(ToolCallRow, {
      toolCall: { id: 't', name: 'mcp__srv__check', args: { a: 1 }, status: 'running', detail: { type: 'mcp', server: 'srv', tool: 'check', args: { a: 1 } }, result: 'Check 2/5', ...over }, sessionKey: 'sk', highlighted: true,
    }));
    expect(paint({})).toContain('data-testid="tool-call-partial"');
    // With no typed detail the card already prints it as its result.
    expect(paint({ detail: undefined }).split('Check 2/5').length - 1).toBe(1);
    expect(paint({ status: 'success' })).not.toContain('tool-call-partial');
  });
});

describe('the row hands its partial to the card', () => {
  /** The row's markup with its body open. */
  function paint(tc: ToolCall): string {
    // A running row opens its body by itself 250 ms in (CHAT-TOOL-03), which a
    // static render never reaches; a highlighted row is open from its first one.
    return renderToStaticMarkup(createElement(ToolCallRow, { toolCall: tc, sessionKey: 'sk', highlighted: true }));
  }

  test('both windows show the last eight lines, and the partial only once', () => {
    // With the typed detail the server sends at `stream:tool_call`, and without
    // any, as the row comes off the SSE in the window you sent from.
    for (const detail of [{ type: 'shell' as const, command: 'bun test' }, undefined]) {
      const html = paint(bashRow({ detail, result: twentyLines }));
      expect(html).toContain('data-testid="shell-running-tail"');
      expect(html).toContain('>r20<');
      expect(html).toContain('>r13<');
      expect(html).not.toContain('>r12<');
      expect(html).not.toContain('data-testid="tool-call-result"');
    }
  });

  test('a closed row shows its final output, and no tail', () => {
    const html = paint(bashRow({ status: 'success', detail: { type: 'shell', command: 'bun test', output: '400 pass' }, result: '400 pass' }));
    expect(html).not.toContain('shell-running-tail');
    expect(html).toContain('data-testid="tool-call-result"');
    expect(html).toContain('400 pass');
  });
});
