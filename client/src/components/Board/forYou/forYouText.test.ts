/** @covers KANBAN-REVIEW-DECIDE-01 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask, CardComment } from '../../../lib/board';
import { askersWords, askedPictures, asksReadably, forYouAsk, forYouPictures, forYouSource, forYouTitle, plainProjectName, splitAsk } from './forYouText';

const tr = (key: string) => key;

describe('what a card asks', () => {
  test('the declared question, not the cut note of what it waits for', () => {
    const task = { status: 'todo', humanAsk: 'Unisco le prove corrette?', waitOnPerson: { reason: 'waits', detail: 'due minuti di ballo, poi «Entra con questo' } } as BoardTask;
    expect(forYouAsk(task, tr)).toBe('Unisco le prove corrette?');
  });
  test('the same in Review, where the place itself carries the note as its question', () => {
    const task = {
      status: 'review', humanAsk: 'Unisco le prove corrette?', waitOnPerson: { reason: 'waits', detail: 'due minuti di ballo, poi «Entra' },
      reviewPlace: { section: 'you', reason: { key: 'board.review.ask.question', vars: { question: 'due minuti di ballo, poi «Entra' } }, lands: false },
    } as unknown as BoardTask;
    expect(forYouAsk(task, tr)).toBe('Unisco le prove corrette?');
  });
  test('with no declared question the note is what there is', () => {
    const task = { status: 'todo', waitOnPerson: { reason: 'waits', detail: 'la tua prova sul telefono' } } as BoardTask;
    expect(forYouAsk(task, tr)).toBe('la tua prova sul telefono');
  });
});

describe('the title of a request', () => {
  test('the sentence the asker wrote, else the question whole', () => {
    expect(forYouTitle({ status: 'todo', text: 'Card', humanAsk: 'Unisco?', humanAskShort: 'Pubblico i colori?' } as BoardTask, tr)).toBe('Pubblico i colori?');
    expect(forYouTitle({ status: 'todo', text: 'Card', humanAsk: 'Pubblico i colori nuovi sul sito?' } as BoardTask, tr)).toBe('Pubblico i colori nuovi sul sito?');
  });
  test('the rest of an ask stays apart from the sentence that asks, word for word', () => {
    const ask = 'La replica scrive 0,86 GB l\'ora con le chat al lavoro. Chiudo la card così?';
    expect(splitAsk(ask).lead).toBe(ask.replace(' Chiudo la card così?', ''));
    // A question quoted after the one that asks never takes its place.
    expect(splitAsk('Do I send this reminder to Ada tonight? «Was the server moved? Thank you.»').title).toBe('Do I send this reminder to Ada tonight?');
    expect(splitAsk('Niente domande qui. Solo un avviso.')).toEqual({ title: 'Niente domande qui. Solo un avviso.', lead: null });
  });
  test('with no short sentence the title is the question while it can be read alone, else the card\'s name', () => {
    const title = (humanAsk: string) => forYouTitle({ status: 'todo', text: 'Card', humanAsk } as BoardTask, tr);
    // Under five words, or a bare pronoun for its object: the name. The three of the live board first.
    for (const ask of [
      'Le cartelle pesano 45,6 GB. Va bene?', 'Il lavoro è pronto e verde. Lo unisco io?',
      'Ci sono 11 cartelle di render. Le sposto su iCloud togliendole dal disco?', 'Unisco?',
      'It is green. Shall I merge it?', 'They take 6 GB. Should I move them to iCloud tonight?',
    ]) expect(title(ask)).toBe('Card');
    // «La» and «le» are articles too, and a question with its subject stays; torn from the sentence before it, no.
    for (const [lead, ask] of [
      ['Ne restano due. ', 'Quale casella di Andrea (indirizzo e provider) va chiusa?'],
      ['È pronto. ', "Metto in produzione l'avviso che scrive ad admin@example.com se il controllo fallisce?"],
      ['Costano poco. ', 'Le revisioni brevi le faccio rileggere tutte insieme la sera?'],
      ['', 'La barra scatta anche quando la finestra dorme: lo consideriamo normale?'],
      ['', 'Lo spazio sul disco lo libero togliendo le copie?'],
    ] as const) expect(title(lead + ask)).toBe(lead ? 'Card' : ask);
  });
  test('out of launches the board asks with the name of the card, and why it stopped stays under the question', () => {
    const task = {
      status: 'review', text: 'Card', humanAskClass: 'decision', humanAsk: 'Tetto della card: 16 tentativi, ultima causa: the disk is full.. Non riparte da sola: rimettila in Todo per altri 8 tentativi, oppure chiudila.', // allow-italian: the server's note
      reviewPlace: { section: 'you', reason: { key: 'board.review.ask.spent', vars: { tries: '16' } }, lands: false },
    } as unknown as BoardTask;
    const said = (key: string, vars?: Record<string, string>) => (key === 'board.forYou.spent' ? `"${vars!.title}" stopped after ${vars!.tries} tries: shall I try again?` : `Last cause: ${vars!.cause}.`);
    expect(forYouTitle(task, said)).toBe('"Card" stopped after 16 tries: shall I try again?');
    expect(splitAsk(forYouAsk(task, said)).lead).toBe('Last cause: the disk is full.');
    expect(asksReadably(task)).toBe(true);
    // A long name is shortened, never the question; one of several sentences keeps its first.
    const named = (text: string) => forYouTitle({ ...task, text }, said);
    expect(named('Write a very long name that goes on and on well past the sixty characters it may take')).toBe('"Write a very long name that goes on and on well past the…" stopped after 16 tries: shall I try again?');
    expect(named('Ready? Then it goes out.')).toBe('"Ready" stopped after 16 tries: shall I try again?');
    expect(forYouAsk({ ...task, humanAsk: 'Tetto della card: 16 tentativi, ultima causa: non scritta. Non riparte da sola: chiudila.' } as BoardTask, said)).toBe('"Card" stopped after 16 tries: shall I try again?'); // allow-italian: the server's note
  });
  test('a note cut mid sentence is never a title: the card\'s name is', () => {
    const task = { status: 'todo', text: 'Dance Room', waitOnPerson: { reason: 'waits', detail: 'due minuti di ballo, poi «Entra con questo' } } as BoardTask;
    expect(forYouTitle(task, tr)).toBe('Dance Room');
  });
});

test('a clip comes before the stills', () => {
  expect(forYouPictures({ previewImage: '/tmp/a.png', previewImages: ['/tmp/b.webm'] } as BoardTask)).toEqual(['/tmp/b.webm', '/tmp/a.png']);
});

describe('a card with two questions: what is read and what a button answers are the same one', () => {
  const thread = { content: '```question\nUnisco adesso, senza aspettare il controllo?\n- Sì (consigliata)\n- No\n```', media: ['/tmp/proof.png', '/tmp/notes.md'] } as unknown as CardComment;
  const card = { status: 'review', text: 'Card', humanAsk: 'Il controllo non parte: che faccio?' } as BoardTask;
  test('the declared one with its own sentence or answers: title and buttons are its', () => {
    const own = { ...card, humanAskShort: 'Vado avanti senza controlli?', humanAskOptions: ['Vai', 'Aspetta'] } as BoardTask;
    expect(forYouSource(own, thread)).toBe('ask');
    expect(forYouTitle(own, tr, thread)).toBe('Vado avanti senza controlli?');
  });
  test('the declared one with no answers of its own: the thread\'s question and its answers, never a sentence about another', () => {
    expect(forYouSource(card, thread)).toBe('thread');
    expect(forYouTitle(card, tr, thread)).toBe('Unisco adesso, senza aspettare il controllo?');
    expect(forYouAsk(card, tr, thread)).toBe('Unisco adesso, senza aspettare il controllo?');
  });
  test('a question asked at work is read in its asker\'s own sentence, never in the one of another question', () => {
    const open = { id: 'q1', question: 'Ci sono 11 cartelle ferme. Le sposto su iCloud?', short: 'Sposto su iCloud 11 cartelle ferme?', yes: 'Si recuperano da lì.' };
    const asked = { status: 'todo', text: 'Card', openQuestions: [open] } as unknown as BoardTask;
    expect(forYouTitle(asked, tr)).toBe(open.short);
    expect(askersWords(asked, 'open')).toEqual({ short: open.short, yes: open.yes });
    // It brought none, and the card's sentence is about the declared one.
    const bare = { ...asked, humanAsk: 'Unisco?', humanAskShort: 'Pubblico i colori?', openQuestions: [{ ...open, short: undefined, yes: undefined }] } as unknown as BoardTask;
    expect(askersWords(bare, 'open')).toEqual({ short: undefined, yes: undefined });
    expect(askersWords(bare, 'ask').short).toBe('Pubblico i colori?');
  });
  // Seen on real cards: the thread keeps an earlier report that ends with the order to merge, and it covered the
  // question that waits, one of them a deletion that cannot be undone.
  const block = (text: string, ...options: string[]) => ({ content: ['```question', text, ...options.map((o) => `- ${o}`), '```'].join('\n') }) as CardComment;
  test('a report that asks nothing never covers the declared question, whatever it offers', () => {
    const report = block('Fatto sul ramo locale, non unito. 17 prove verdi. Vista da telefono non provata.', 'Uniscilo (consigliata)', 'Da correggere');
    const own = { ...card, humanAsk: 'La striscia ti va? Se sì la unisco.' } as BoardTask;
    expect(forYouSource(own, report)).toBe('ask');
    expect(forYouAsk(own, tr, report)).toBe('La striscia ti va? Se sì la unisco.');
  });
  test('a question of the thread whose one answer is the merge order leaves the declared one', () => {
    const order = block('Restano momenti in cui salgono. Confermi a occhio che così va?', 'Landa su main');
    expect(forYouSource({ ...card, humanAsk: 'Nella clip le spalle sono abbastanza ferme?' } as BoardTask, order)).toBe('ask');
    // With nothing else asked, that one is still the card's.
    expect(forYouSource({ status: 'review', text: 'Card' } as BoardTask, order)).toBe('thread');
  });
  test('a question asked at work is not covered by the report that came before it', () => {
    const report = block('Corretti entrambi gli avvisi. Pulizia dei rami in un\'altra card.', 'Landa su main');
    const open = { id: 'q1', question: 'Posso cancellare i tre rami vecchi?', options: [{ label: 'Sì, cancellali' }] };
    const asked = { status: 'in_progress', text: 'Card', openQuestions: [open] } as unknown as BoardTask;
    expect(forYouSource(asked, report)).toBe('open');
    expect(forYouAsk(asked, tr, report)).toBe(open.question);
  });
  test('a choice shows what was attached to its question, not the card\'s cover', () => {
    expect(askedPictures({ ...card, previewImage: '/tmp/cover.png' } as BoardTask, thread)).toEqual(['/tmp/proof.png']);
    expect(askedPictures({ ...card, previewImage: '/tmp/cover.png' } as BoardTask, null)).toEqual([]);
  });
});

test('two projects of one name are told apart by the folder that holds them, never by a code', () => {
  expect(plainProjectName('app-x1', 'app (app-x1)', '/Users/x/Clienti/app')).toBe('app (Clienti)');
  expect(plainProjectName('app-x1', 'app', '/Users/x/Clienti/app')).toBe('app');
  expect(plainProjectName('app-x1', 'app (app-x1)', null)).toBe('app');
});
