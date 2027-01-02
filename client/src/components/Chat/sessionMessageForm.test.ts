/**
 * ONE FORM, HELD BY A GUARD (rule 5 of the messages between sessions).
 *
 * The blocks and the calls that carry words from one session to another are
 * drawn by `SessionMessage.tsx` and by nothing else. A new surface that reads
 * one of them to draw its own card, or a server path that writes one without a
 * sender, fails here, in the file that did it.
 *
 * @covers CHAT-AGENTMSG-02, CHAT-AGENTMSG-03
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dir, '../../../..');

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(e.name) && !/\.(test|fixture)\.tsx?$/.test(e.name)) out.push(path);
  }
  return out;
}
const code = (path: string) => readFileSync(join(ROOT, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const holding = (dir: string, re: RegExp) => sources(dir).filter((p) => re.test(code(p))).map((p) => relative('.', p)).sort();

describe('on screen', () => {
  test('only the entry builders read what a message between sessions is', () => {
    // Who asks «is this row another session's?» goes through `receivedEntries`.
    expect(holding('client/src', /['"]agent-message['"]|\breceivedSessionMessage\(/)).toEqual([
      'client/src/components/Chat/sessionMessageEntry.ts',
      'client/src/hooks/usePanelLifecycle.ts', // the column's one line, not a drawing
    ]);
  });

  test('a sub-agent\'s results are drawn from their entries, never card by card', () => {
    expect(holding('client/src', /\.results\.map\(/).filter((p) => /subagentResultOf|SubagentResultBlock|subagent-result/.test(code(p)))).toEqual([
      'client/src/components/Chat/ShownResultsLine.tsx', // names only: the results are above
      'client/src/components/Chat/sessionMessageEntry.ts',
      'client/src/components/Chat/subagentResult.ts', // the ids the strip leaves out
    ]);
  });

  test('a call that writes to another session has no card of its own', () => {
    const drawn = holding('client/src', /['"]agent_message['"]/).filter((p) => p.endsWith('.tsx'));
    expect(drawn).toEqual(['client/src/components/Chat/ToolCards.tsx']);
    // There it is the text a person is asked to allow, before it is a message.
    expect(code(drawn[0]!)).toMatch(/case 'agent_message':\s*return detail\.message \? <ClampedPre/);
  });

  test('one component draws the row, and it is the only one with its mark', () => {
    expect(holding('client/src', /data-testid="session-message"/)).toEqual(['client/src/components/Chat/SessionMessage.tsx']);
  });
});
