/** The two parts of Review, drawn from made-up places: what decides them lives in `shared/`, not here. */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DecideWhenChoice, ReviewAsk, ReviewSections, type ReviewPlace } from './ReviewSections';

const entry = (id: string, place: ReviewPlace) => ({ id, title: `Card ${id}`, place });
const draw = (entries: ReturnType<typeof entry>[]) => renderToStaticMarkup(
  <ReviewSections entries={entries} renderCard={(e) => <ReviewAsk question={e.place.reason!} answers={[]} />} onOpen={() => {}} decideWhen="needed" onDecideWhen={() => {}} everyProject />,
);

describe('Review in two parts', () => {
  test('a card is drawn once, in its own part: whole where it asks, a short row where it goes on', () => {
    const html = draw([entry('a', { section: 'moving', at: 'Controlli in corso' }), entry('b', { section: 'you', reason: 'Lo pubblico?' })]);
    const [yours, moving] = html.split('data-testid="review-moving"');
    expect(yours).toContain('Lo pubblico?');
    expect(yours).not.toContain('Card a');
    expect(moving).toContain('Card a');
    expect(moving).toContain('Controlli in corso');
    expect(moving).not.toContain('Lo pubblico?');
    expect(html.match(/data-task-card="a"/g)).toHaveLength(1);
  });
  test('nothing to decide is said in one line, and an empty second part is not drawn', () => {
    const html = draw([]);
    expect(html).toContain('Niente da decidere');
    expect(html).not.toContain('review-moving');
    expect(draw([entry('b', { section: 'you', reason: 'Lo pubblico?' })])).not.toContain('Niente da decidere');
  });
  test('the recommended answer is the filled one, and only that', () => {
    const html = renderToStaticMarkup(<ReviewAsk question="Lo mando?" answers={[{ id: 'send', label: 'Manda', recommended: true, onPick: () => {} }, { id: 'leave', label: 'Lascia stare', onPick: () => {} }]} />);
    expect(html.match(/bg-emerald-700/g)).toHaveLength(1);
    expect(html.indexOf('bg-emerald-700')).toBeLessThan(html.indexOf('Manda'));
  });
  test('one choice is on, and only the general board says where a single project has its own', () => {
    const at = (everyProject: boolean) => renderToStaticMarkup(<DecideWhenChoice value="always" onChange={() => {}} everyProject={everyProject} />);
    expect(at(true).match(/aria-checked="true"/g)).toHaveLength(1);
    expect(at(true)).toMatch(/aria-checked="true"[^>]*data-testid="review-when-always"/);
    expect(at(true)).toContain('Vale per tutti i progetti');
    expect(at(false)).not.toContain('Vale per tutti i progetti');
  });
});
