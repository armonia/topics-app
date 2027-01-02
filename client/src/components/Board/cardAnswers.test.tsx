/**
 * The answers a card of the columns draws are the ones of the question it reads: an old report kept in its thread never
 * puts its buttons under the question that waits.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask, CardComment } from '../../lib/board';
import { useCardDecision } from './useCardDecision';

const block = (text: string, ...options: string[]) => ({ id: 'c1', content: ['```question', text, ...options.map((o) => `- ${o}`), '```'].join('\n') }) as CardComment;
const reviewing = (humanAsk: string) => ({
  id: 't1', projectId: 'p', text: 'Card', status: 'review', humanAsk,
  reviewPlace: { section: 'you', reason: { key: 'board.review.ask.question', vars: { question: humanAsk } }, lands: false },
}) as unknown as BoardTask;

function Face({ task, comment, usable }: { task: BoardTask; comment: CardComment; usable: string[] }) {
  const { answers, question } = useCardDecision(task, {
    asked: task.humanAsk!, change: null, comment, usable, buttons: 'all', replying: false, decision: undefined,
    onReplying: () => {}, onDone: () => {}, onError: () => {}, onLanding: () => {}, height: () => undefined,
  });
  return <p>{question} | {answers.map((a) => a.label).join(' / ')}</p>;
}
const drawn = (task: BoardTask, comment: CardComment, usable: string[]) => renderToStaticMarkup(<Face task={task} comment={comment} usable={usable} />);

describe('the answers on a card', () => {
  test('the buttons of a report that asks nothing are not drawn under the declared question', () => {
    const report = block('Fatto sul ramo locale, non unito. Vista da telefono non provata.', 'Uniscilo', 'Da correggere');
    const html = drawn(reviewing('La striscia ti va? Se sì la unisco.'), report, ['Uniscilo', 'Da correggere']);
    expect(html).toContain('La striscia ti va?');
    expect(html).not.toContain('Uniscilo');
    expect(html).not.toContain('Da correggere');
  });
  test('a question of the thread that asks keeps its own answers', () => {
    const asks = block('Lo unisco adesso, senza aspettare?', 'Sì, adesso', 'No, aspetta');
    expect(drawn(reviewing('Il controllo non parte: che faccio?'), asks, ['Sì, adesso', 'No, aspetta'])).toContain('Sì, adesso');
  });
});
