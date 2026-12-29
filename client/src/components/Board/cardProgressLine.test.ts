/**
 * @covers KANBAN-109
 * The progress line of a card in progress: its text, checked as a value.
 *
 * These are facts about the output, not about the source: an empty line where
 * a tool step belongs, or the agent's whole word instead of its first line,
 * fails here and not only in a rendered page.
 */
import { describe, expect, test } from 'bun:test';
import { cardProgressLine } from './cardProgressLine';
import { t } from '../../lib/i18n';
import { loadToolWords } from '../../lib/toolWords';
import { LONG_COMMAND, LONG_COMMAND_SAYS } from '../../../../tests/helpers/long-command';

await loadToolWords();

const tr = (key: string, vars?: Record<string, string>) => t(key, 'it', vars);

const tool = { name: 'Bash', input: 'bun run test:unit', since: 0 };
const working = { tr, lastTool: tool, retry: undefined, working: true, showsQuestion: true, bodyText: 'Ho letto il brief.' };

describe('cardProgressLine', () => {
  test('il passo del tool in corso è la riga, detto a parole', () => {
    expect(cardProgressLine(working)).toBe('Lancia i test');
  });

  test('un tool senza input dice comunque cosa fa', () => {
    expect(cardProgressLine({ ...working, lastTool: { ...tool, input: null } })).toBe('Lancia un comando');
  });

  test('of a long command the card says the piece that counts, never the command', () => {
    expect(cardProgressLine({ ...working, lastTool: { ...tool, input: LONG_COMMAND } })).toBe(LONG_COMMAND_SAYS);
  });

  test('senza tool in corso la riga è la PRIMA riga dell\'agente, mai il testo intero', () => {
    const r = cardProgressLine({ ...working, lastTool: null, bodyText: 'Prima riga.\nSeconda riga, che non deve comparire.' });
    expect(r).toBe('Prima riga.');
  });

  test('il markdown non entra nella riga', () => {
    expect(cardProgressLine({ ...working, lastTool: null, bodyText: '**Fatto**: vedi `Card.tsx`' })).not.toContain('**');
  });

  test('un testo vuoto o di soli a capo non produce una riga', () => {
    expect(cardProgressLine({ ...working, lastTool: null, bodyText: '' })).toBe('');
    expect(cardProgressLine({ ...working, lastTool: null, bodyText: '\n  \n' })).toBe('');
    expect(cardProgressLine({ ...working, lastTool: null, bodyText: null })).toBe('');
  });

  test('una card che non lavora, o in retry, non mostra il passo del tool', () => {
    expect(cardProgressLine({ ...working, working: false, bodyText: null })).toBe('');
    expect(cardProgressLine({ ...working, retry: { attempt: 2 }, bodyText: null })).toBe('');
  });

  test('senza domanda visibile (showsQuestion false) il testo dell\'agente non diventa la riga', () => {
    expect(cardProgressLine({ ...working, lastTool: null, showsQuestion: false })).toBe('');
  });
});
