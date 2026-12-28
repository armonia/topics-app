/**
 * The card's line is a service line: its own sentence and the link, never a
 * bubble and never the chat's last word.
 *
 * @covers KANBAN-103
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardBornLine } from './CardBornLine';
import { cardBornOf, isMachineRow, messageToSpeak } from './machineRow';

const blocks = [{ kind: 'card-born' as const, taskId: 'task-1', title: 'Fix the login' }];

describe('the line of a request that became a card', () => {
  test('is a machine row, so it is not read as the last answer', () => {
    expect(isMachineRow(blocks)).toBe(true);
    expect(messageToSpeak([{ role: 'assistant', content: 'line', blocks }])).toBeUndefined();
  });

  test('draws the title and a link to the card', () => {
    const html = renderToStaticMarkup(<CardBornLine card={cardBornOf(blocks)!} />);
    expect(html).toContain('Fix the login');
    expect(html).toContain('href="/task/task-1"');
  });
});
