/**
 * The questions a card draws, read from comments in the shapes their writers leave (copied from the board's own rows).
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { describe, expect, test } from 'bun:test';
import { questionBlock } from '../../../../shared/board';
import { readAsk, readHumanAsk, readOpenQuestions, readRoutedQuestion, splitExplanation, stoppedQuestion, sendBackWhy } from './cardAsk';

const block = (question: string, options: string[]) => ({ content: questionBlock(question, options) });

describe('what a card asks', () => {
  test('the recommended answer comes first, and what is sent is the whole option', () => {
    const [step] = readAsk(block('Come chiudo?', ['Aspetto', 'Preparo i testi (consigliata)', 'Ti scrivo io']));
    expect(step!.options.map((o) => [o.label, o.recommended])).toEqual([['Preparo i testi', true], ['Aspetto', false], ['Ti scrivo io', false]]);
    expect(step!.options[0]!.words).toBe('Preparo i testi (consigliata)');
  });

  test('what the server wrote around a question it carried is read, not shown', () => {
    const asked = "Domanda a meta' turno:  Unisco io adesso? Il prossimo giro è alle 5:00.  Classe: decisione";
    expect(readRoutedQuestion(asked)).toEqual({ question: 'Unisco io adesso? Il prossimo giro è alle 5:00.', askClass: 'decision', pictureOf: new Map() });
    expect(readRoutedQuestion('Quale sfondo uso?').question).toBe('Quale sfondo uso?');
  });

  test('money, the public, people and what is irreversible ask for a pause; the class of the card counts when the question has none', () => {
    const consent = (question: string, cls?: string) => readAsk(block(question, ['Sì', 'No']), cls)[0]!.consent;
    expect(consent('Spendo? Classe: soldi')).toBe(true);
    expect(consent('Quale? Classe: da vedere', 'money')).toBe(false);
    expect(consent('Cancello?', 'irreversible')).toBe(true);
    expect(consent('Cancello?')).toBe(false);
    // The answer itself commits the person, whatever the class: a merge, a send.
    expect(readAsk(block('Procedo?', ['Landa su main', 'No']))[0]!.consent).toBe(true);
    expect(readAsk(block('Mando?', ['Conferma', 'No']))[0]!.consent).toBe(true);
  });

  test('each answer has its own picture, and one nobody claims stands beside the question', () => {
    const steps = readAsk({
      ...block('Quale sfondo? Immagini: Grigio caldo = n. 1, Blu, notte = n. 2 Classe: da vedere', ['Blu, notte', 'Grigio caldo (il più letto) (consigliata)']),
      media: ['/m/grigio.png', '/m/blu.png', '/m/oggi.png', '/m/conti.txt'],
    });
    expect(steps[0]!.question).toBe('Quale sfondo?');
    expect(steps[0]!.options.map((o) => [o.label, o.why, o.picture])).toEqual([['Grigio caldo', 'il più letto', '/m/grigio.png'], ['Blu, notte', undefined, '/m/blu.png']]);
    expect(steps[0]!.pictures).toEqual(['/m/oggi.png']);
  });

  test('two questions of one ask are two steps', () => {
    const content = [questionBlock("Domanda a meta' turno: A che ora?", ['Alle 18']), questionBlock('Anche a oggi?', ['Sì'])].join('\n\n');
    expect(readAsk({ content }).map((s) => s.question)).toEqual(['A che ora?', 'Anche a oggi?']);
  });

  test('an explanation is the last bracket, whole, and only when it says something', () => {
    expect(splitExplanation('Togli solo le cache (arriva appena al 25%)')).toEqual({ label: 'Togli solo le cache', why: 'arriva appena al 25%' });
    expect(splitExplanation('Riporta la storia (con un merge (rischioso))')).toEqual({ label: 'Riporta la storia', why: 'con un merge (rischioso)' });
    expect(splitExplanation('Opzione (A)')).toEqual({ label: 'Opzione (A)' });
    expect(splitExplanation('Sono al Mac: apri il consenso')).toEqual({ label: 'Sono al Mac: apri il consenso' });
  });
});

test('a question asked while the agent works is read from its row, the recommended answer first', () => {
  const [step] = readOpenQuestions([{
    id: 'q', topicId: 't', taskId: 'c', question: 'Warm or cool?', class: 'money', images: ['/m/both.png'], createdAt: '2026-12-29T10:00:00Z',
    options: [{ label: 'Cool grey', image: '/m/cool.png' }, { label: 'Warm grey', description: 'as the site', recommended: true }],
  }]);
  expect(step).toEqual({
    question: 'Warm or cool?', askClass: 'money',
    consent: true, pictures: ['/m/both.png'],
    options: [
      { words: 'Warm grey', label: 'Warm grey', recommended: true, why: 'as the site' },
      { words: 'Cool grey', label: 'Cool grey', recommended: false, picture: '/m/cool.png' },
    ],
  });
});

describe('a question without its own answers', () => {
  test('a card at work says whole what its turn is stopped on', () => {
    const carried = block("Domanda a meta' turno:  Accendo i promemoria?  Classe: decisione", ['Sì', 'Non ora']);
    expect(stoppedQuestion(carried, undefined)).toBe('Accendo i promemoria?');
    expect(stoppedQuestion(null, "Domanda a meta' turno:  Accendo?")).toBe('Accendo?');
    expect(stoppedQuestion(null, undefined)).toBeNull();
  });

  test('the answers of a delivery come with the recommended one first, and a merge asks for a pause', () => {
    const [step] = readHumanAsk('Unisco?', ['Aspetto', 'Unisci (consigliata)'], 'decision');
    expect(step!.options.map((o) => [o.label, o.recommended])).toEqual([['Unisci', true], ['Aspetto', false]]);
    expect(readHumanAsk('Come chiudo?', ['Landa su main', 'No'])[0]!.consent).toBe(true);
  });
});

/** @covers KANBAN-FOR-YOU-LIST-01 */
describe('why send back comes first', () => {
  const card = { asked: false, spent: false, correctFirst: true, unfinished: true };
  test('a delivery the agent did not make is said where nothing is asked', () => {
    expect(sendBackWhy(card)).toBe('unfinished');
  });
  test('a question that stands speaks alone', () => {
    expect(sendBackWhy({ ...card, asked: true })).toBeNull();
  });
  test('red checks are said with or without a question; nothing is said when approving comes first', () => {
    expect(sendBackWhy({ ...card, unfinished: false, asked: true })).toBe('checksRed');
    expect(sendBackWhy({ ...card, correctFirst: false })).toBeNull();
    expect(sendBackWhy({ ...card, spent: true })).toBeNull();
  });
});
