/** @covers MENTION-01 */
import { describe, expect, test } from 'bun:test';
import { addMention, findMentionQuery, mentionsPresent, searchMentions, type MentionCandidate } from './mentionSearch';
import { encodeMentions, mentionsIn } from '../../../shared/mention';

const thing = (name: string, over: Partial<MentionCandidate> = {}): MentionCandidate =>
  ({ kind: 'chat', id: name, name, at: 0, near: false, ...over });

describe('searchMentions', () => {
  const things = [
    thing('Pulizia dello spazio', { at: 10 }),
    thing('Pulizia del codice', { at: 30 }),
    thing('Però Città', { at: 20, near: true }),
    thing('store.ts', { kind: 'file', id: '/p/src/lib/store.ts' }),
  ];
  const names = (query: string) => searchMentions(things, query).map((t) => t.name);

  test('every word starts a word of the name, in any order', () => {
    expect(names('pulizia dello')).toEqual(['Pulizia dello spazio']);
    expect(names('spaz puli')).toEqual(['Pulizia dello spazio']);
    expect(names('ulizia')).toEqual([]);
  });

  test('case and accents do not count', () => {
    expect(names('PERO citta')).toEqual(['Però Città']);
  });

  test('the same project first, then the most recent', () => {
    expect(names('')).toEqual(['Però Città', 'Pulizia del codice', 'Pulizia dello spazio', 'store.ts']);
  });

  test('a file is found by a piece of its path', () => {
    expect(names('src/lib')).toEqual(['store.ts']);
  });

  test('one kind cannot take the whole list', () => {
    const many = Array.from({ length: 40 }, (_, i) => thing(`nota ${i}`));
    expect(searchMentions([...many, thing('nota.md', { kind: 'file' })], 'nota').map((t) => t.kind)).toContain('file');
  });
});

describe('findMentionQuery', () => {
  const at = (value: string, picked: MentionCandidate[] = []) => findMentionQuery(value, value.length, picked)?.query ?? null;

  test('opens at the start or after a space, and holds spaces', () => {
    expect(at('@')).toBe('');
    expect(at('se ne occupa @pulizia dello spazio')).toBe('pulizia dello spazio');
  });

  test('not inside a word, not across lines, not over a long sentence', () => {
    expect(at('scrivi a a@b.com')).toBeNull();
    expect(at('@pulizia\npoi')).toBeNull();
    expect(at('@uno due tre quattro cinque sei sette')).toBeNull();
  });

  test('a mention already picked is left alone', () => {
    expect(at('@Pulizia dello spazio e poi', [thing('Pulizia dello spazio')])).toBeNull();
  });
});

describe('picked mentions', () => {
  test('two things of one name are told apart', () => {
    const first = addMention([], thing('note', { id: 'a' }));
    const second = addMention(first.refs, thing('note', { id: 'b' }));
    expect(second.ref.name).toBe('note (2)');
    expect(addMention(second.refs, thing('note', { id: 'a' })).refs).toHaveLength(2);
  });

  test('a pick whose name left the text is not one any more', () => {
    const refs = [thing('uno'), thing('due')];
    expect(mentionsPresent('ciao @uno', refs).map((r) => r.name)).toEqual(['uno']);
  });
});

describe('real names, as the database holds them', () => {
  const chat = (id: string, name: string): MentionCandidate => ({ kind: 'chat', id, name, at: 1, near: true });
  const file = (path: string): MentionCandidate => ({ kind: 'file', id: `/p/${path}`, name: path.slice(path.lastIndexOf('/') + 1), at: 0, near: true, projectPath: '/p' });

  test.each([
    '[claude] Porto al verde la CI',
    'Menzioni  @ universali\nper chat',
    'Perché   «così» non va?',
    '[id].tsx',
  ])('%j picked from the menu is sent as a link', (name) => {
    const added = addMention([], { kind: 'chat', id: 'c1', name });
    const written = `guarda @${added.ref.name} per favore`;
    expect(mentionsPresent(written, added.refs)).toHaveLength(1);
    expect(mentionsIn(encodeMentions(written, added.refs)).map((m) => m.id)).toEqual(['c1']);
  });

  test('scattered letters find a file again, after every word match', () => {
    const things = [file('server/routes/chat.ts'), file('shared/board.ts'), chat('c1', 'brd notes')];
    expect(searchMentions(things, 'srchat').map((t) => t.id)).toEqual(['/p/server/routes/chat.ts']);
    expect(searchMentions(things, 'brd').map((t) => t.id)).toEqual(['c1', '/p/shared/board.ts']);
  });
});
