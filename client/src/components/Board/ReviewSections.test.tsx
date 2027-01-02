/**
 * The two parts of Review, drawn from the server's `reviewPlace`: nothing here works out whose a card is.
 *
 * @covers KANBAN-REVIEW-PARTS-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { columnOfCard, reviewPlaceOf, reviewPlaceText, type CardReviewPlace } from '../../lib/reviewPlace';
import { splitReview } from '../../lib/reviewPlaceRule';
import { waitsOnPerson } from '../../lib/waitsOnPerson';
import { AnswerButtons, type CardAnswer } from './AnswerButtons';
import { DecideWhenChoice, ReviewSections } from './ReviewSections';

const you = (code: string, question?: string): CardReviewPlace => ({ section: 'you', reason: { key: `board.review.ask.${code}`, vars: question ? { question } : {} }, lands: true });
const moving = (code: string): CardReviewPlace => ({ section: 'moving', at: { key: `board.review.at.${code}` }, lands: true });
const card = (id: string, reviewPlace?: CardReviewPlace) => ({ id, projectId: 'p', text: `Card ${id}`, status: 'review' as const, reviewPlace });
const say = (key: string) => `[${key}]`;

const draw = (cards: ReturnType<typeof card>[]) => {
  const parts = splitReview(cards);
  return renderToStaticMarkup(
    <ReviewSections
      yours={parts.yours} yoursTotal={parts.yours.length} moving={parts.moving} onOpen={() => {}}
      renderCard={(c) => <p key={c.id}>{reviewPlaceText(reviewPlaceOf(c)!, say)}</p>}
      renderMenu={(_c, row) => row({} as Parameters<typeof row>[0])}
      decideWhen={{ value: 'needed', onChange: () => {}, everyProject: true }}
    />,
  );
};

describe('Review in two parts', () => {
  test('a card is drawn once, in its own part: whole where it asks, a short row where it goes on', () => {
    const html = draw([card('a', moving('checks')), card('b', you('question', 'Lo pubblico?'))]);
    const [yours, rest] = html.split('data-testid="review-moving"');
    expect(yours).toContain('Lo pubblico?');
    expect(yours).not.toContain('Card a');
    expect(rest).toContain('Card a');
    expect(rest).toContain('Controlli in corso');
    expect(rest).not.toContain('Lo pubblico?');
    expect(html.match(/data-task-card="a"/g)).toHaveLength(1);
  });
  test('nothing to decide is said in one line, and an empty second part is not drawn', () => {
    expect(draw([])).toContain('Niente da decidere');
    expect(draw([])).not.toContain('review-moving');
    expect(draw([card('b', you('approve'))])).not.toContain('Niente da decidere');
  });
  test('the recommended answer is the filled one, and only that', () => {
    const html = renderToStaticMarkup(<AnswerButtons marked={0} enter="" busy={false} onPicture={() => {}} answers={[{ id: 'send', label: 'Manda', recommended: true, onPick: () => {} }, { id: 'leave', label: 'Lascia stare', onPick: () => {} }]} />);
    expect(html.match(/bg-emerald-700/g)).toHaveLength(1);
    expect(html.indexOf('bg-emerald-700')).toBeLessThan(html.indexOf('Manda'));
  });
  test('«recommended» is said of the asker\'s pick alone: «Approve» is green without it, «Try again» is neither', () => {
    const draws = (answer: Partial<CardAnswer>) => renderToStaticMarkup(<AnswerButtons marked={null} enter="" busy={false} onPicture={() => {}} answers={[{ id: 'a', label: 'Una', onPick: () => {}, ...answer }]} />);
    const seen = (html: string) => [html.includes('bg-emerald-700'), html.includes('consigliata')];
    expect([draws({ recommended: true }), draws({ main: true }), draws({})].map(seen)).toEqual([[true, true], [true, false], [false, false]]);
  });
  test('one choice is on, and only a choice for every project says where a single one has its own', () => {
    const at = (everyProject: boolean) => renderToStaticMarkup(<DecideWhenChoice value="always" onChange={() => {}} everyProject={everyProject} />);
    expect(at(true).match(/aria-checked="true"/g)).toHaveLength(1);
    expect(at(true)).toMatch(/aria-checked="true"[^>]*data-testid="review-when-always"/);
    expect(at(true)).toContain('Vale per tutti i progetti');
    expect(at(false)).not.toContain('Vale per tutti i progetti');
  });
});

describe('the place is read, never worked out', () => {
  test("the asker's own words win over the key's sentence", () => {
    expect(reviewPlaceText(you('question', ' Spendo 12 euro? '), say)).toBe('Spendo 12 euro?');
    expect(reviewPlaceText(you('look'), say)).toBe('[board.review.ask.look]');
    expect(reviewPlaceText(moving('queued'), say)).toBe('[board.review.at.queued]');
  });
  test('a card with no field is in «up to you» with the generic sentence, and counted there', () => {
    const old = card('old');
    expect(splitReview([old])).toEqual({ yours: [old], moving: [] });
    expect(reviewPlaceText(reviewPlaceOf(old)!, say)).toBe('[board.review.ask.approve]');
    expect(waitsOnPerson(old)).toBe(true);
  });
  test('a card of the CI phase that waits for the person is drawn in Review, the others stay in their column', () => {
    const columns = [{ id: 'review', label: 'Review', base: 'review' as const }, { id: 'ci', label: 'CI', base: 'review' as const, explicitOnly: true }];
    const ci = (place?: CardReviewPlace) => columnOfCard(columns, { ...card('c', place), stage: 'ci' })?.id;
    expect(ci(you('question', 'Lo pubblico?'))).toBe('review');
    expect(ci(moving('approved'))).toBe('ci');
    expect(columnOfCard(columns, card('r', moving('queued')))?.id).toBe('review');
  });
  test('the place is of a card in review: any other keeps its own wait', () => {
    expect(reviewPlaceOf({ status: 'in_progress', reviewPlace: moving('checks') })).toBeNull();
    expect(reviewPlaceOf({ status: 'review', archived: true })).toBeNull();
    expect(waitsOnPerson({ status: 'in_progress' })).toBe(false);
    expect(waitsOnPerson({ status: 'backlog', waitOnPerson: { reason: 'parked' } })).toBe(true);
  });
  test('the two parts keep the order of the column, lose nobody, and count what the badge counts', () => {
    const cards = [card('1', moving('review')), card('2', you('approve')), card('3'), card('4', moving('queued')), card('5', you('look'))];
    const parts = splitReview(cards);
    expect(parts.yours.map((c) => c.id)).toEqual(['2', '3', '5']);
    expect(parts.moving.map((c) => c.id)).toEqual(['1', '4']);
    expect(cards.filter(waitsOnPerson)).toEqual(parts.yours);
  });
});
