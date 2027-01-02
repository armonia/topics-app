/** @covers KANBAN-REVIEW-CARD-01 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask, CardComment } from '../../lib/board';
import { drawerAsk } from './drawerAsk';

const tr = (key: string) => key;
const card = (over: Partial<BoardTask>) => ({ status: 'review', text: 'x', recentComments: [], ...over }) as unknown as BoardTask;
const old = { id: 'c1', content: '```question\nPrima e dopo in movimento, ti vanno?\n- Sì\n- No\n```' } as unknown as CardComment;

describe('the question the drawer shows is the one «For you» and the card show', () => {
  test('a declared question without answers is not covered by an older one of the thread', () => {
    const ask = drawerAsk(card({ humanAsk: 'Le spalle ti sembrano ferme?', humanAskClass: 'visual' }), { ...old, content: '```question\nLa lancio?\n- Landa su main\n```' } as CardComment, tr);
    expect(ask.from).toBe('ask');
    expect(ask.steps.map((s) => s.question)).toEqual(['Le spalle ti sembrano ferme?']);
  });

  test('a question asked at work comes with its answers, and the delivery stands aside', () => {
    const task = card({
      humanAsk: 'Posso cancellare i rami?',
      openQuestions: [{ id: 'q1', topicId: 't', question: 'Posso cancellare da GitHub tre rami?', class: 'irreversible', createdAt: '', options: [{ label: 'Sì, cancellali', description: 'non si recuperano' }, { label: 'No, tienili' }] }],
    });
    const ask = drawerAsk(task, null, tr);
    expect(ask.from).toBe('open');
    expect(ask.steps[0]!.question).toBe('Posso cancellare da GitHub tre rami?');
    expect(ask.steps[0]!.options.map((o) => o.label)).toEqual(['Sì, cancellali', 'No, tienili']);
    expect(ask.steps[0]!.askClass).toBe('irreversible');
    expect(ask.besideDelivery).toBe(true);
  });

  test('a question without choices is beside the delivery too: «Approva» does not answer it', () => {
    expect(drawerAsk(card({ humanAsk: 'Le spalle ti sembrano ferme?' }), null, tr).besideDelivery).toBe(true);
  });

  test('with a choice on screen no delivery button is filled, even when approving answers', () => {
    const ask = drawerAsk(card({ humanAsk: 'Approvi?', humanAskOptions: ['Landa su main', 'Cosa cambiare'] }), null, tr);
    expect(ask.steps[0]!.options.map((o) => o.label)).toEqual(['Cosa cambiare']);
    expect([ask.quietDelivery, ask.besideDelivery]).toEqual([true, false]);
  });

  test('a question that only asks to approve leaves the delivery buttons as they are', () => {
    expect([drawerAsk(card({ humanAsk: 'Approvi?' }), null, tr).quietDelivery, drawerAsk(card({ humanAsk: 'Approvi?' }), null, tr).besideDelivery]).toEqual([false, false]);
  });

  test('with nothing declared the question of the thread stays', () => {
    const ask = drawerAsk(card({}), old, tr);
    expect([ask.from, ask.steps[0]!.question]).toEqual(['thread', 'Prima e dopo in movimento, ti vanno?']);
  });
});
