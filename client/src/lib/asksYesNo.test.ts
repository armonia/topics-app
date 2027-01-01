/**
 * «Approve» stands only under a question a yes can answer.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { describe, expect, test } from 'bun:test';
import { approvalOnFace, asksYesNo } from './asksYesNo';

describe('a question a yes can answer', () => {
  test('Italian', () => {
    for (const q of [
      'Ok a unire?',
      'Va bene il testo «Ti rispondiamo entro domani o dopodomani?»?',
      'La striscia con riferimento ti va? Se sì la unisco.',
      'Metto in produzione la nuova versione?',
      'Posso cancellare dal nodo i doppioni (con originale su Mac)?',
    ]) expect(asksYesNo(q), q).toBe(true);
    for (const q of [
      'Quale direzione preferisci per la home?',
      'Cosa faccio con le copie di lavoro?',
      'Disco al 97%: cosa togliere dal PC?',
      'La unisco oppure aspetto la versione nuova?',
      'Tengo il blu o passo al verde?',
      'A chi la mando?',
      'Che testo metto nella conferma?',
      'Dimmi se va bene.',
      'Ok a unire? E quale titolo metto?',
    ]) expect(asksYesNo(q), q).toBe(false);
  });
  test('English', () => {
    for (const q of ['Merge it?', 'Is the new banner fine?', 'Can I delete the duplicates on the node?']) expect(asksYesNo(q), q).toBe(true);
    for (const q of ['Which one do you prefer?', 'What should happen to the old copies?', 'Ship it now or wait?', 'How should it read?', 'For which project?']) {
      expect(asksYesNo(q), q).toBe(false);
    }
  });
});

test('«Approve» leaves the card only under a question a yes cannot answer', () => {
  expect(approvalOnFace(false, 'Quale indirizzo chiudo?')).toBe(true);
  expect(approvalOnFace(true, 'Metto in produzione la nuova versione?')).toBe(true);
  expect(approvalOnFace(true, 'Quale indirizzo chiudo?')).toBe(false);
});
