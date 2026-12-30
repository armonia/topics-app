/**
 * @covers CHAT-REWRITE-01
 *
 * The shapes below are those found in a real database (2,433 turns a hook
 * asked for): a plain rewrite, a rewrite after more work, several in a row, a
 * hook asking for other work, a reply that only adds a line, an empty one.
 */
import { describe, it, expect } from 'bun:test';
import type { ChatMessage, ContentBlock } from '../../types';
import { collapseRewrites, isRewriteOf } from './rewrittenReport';

const LONG = 'La coda è ripartita dopo tre ore di fermo: avevo riacceso i server di casa, che non reggono quelle prove.\n\nIn fila ci sono quattordici modifiche, compresa la nuova scheda. Il disco ha venticinque gigabyte liberi.\n\nNon chiuderla: aspetta la coda, i lavori spenti e il rimborso.';
const SHORT = 'La coda è ripartita dopo tre ore di fermo. In fila quattordici modifiche, compresa la nuova scheda; disco con venticinque gigabyte liberi.\n\nNon chiuderla: aspetta la coda, i lavori spenti e il rimborso.';
const SHORTEST = 'La coda è ripartita: quattordici modifiche in fila, compresa la nuova scheda, venticinque gigabyte liberi.\n\nNon chiuderla: aspetta la coda e il rimborso.';
const OTHER = 'Retrospettiva fatta: il tempo è andato nelle prove ripetute, ora lo dice una scheda di memoria e la regola nuova sta nel file del progetto.';

let n = 0;
const row = (role: 'user' | 'assistant', blocks: ContentBlock[], extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${++n}`,
  role,
  content: blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n\n'),
  blocks,
  timestamp: new Date(1_800_000_000_000 + n * 1000).toISOString(),
  ...extra,
} as ChatMessage);
const say = (text: string, extra: Partial<ChatMessage> = {}) => row('assistant', [{ kind: 'text', text }], extra);
const person = (text: string) => row('user', [{ kind: 'text', text }]);
const nudge = () => row('user', [{ kind: 'hook-nudge', attempt: 1 }, { kind: 'text', text: 'Too long, write it shorter.' }] as ContentBlock[]);
const tool = (name = 'bash'): ContentBlock => ({ kind: 'tool', toolCall: { id: `t${++n}`, name, args: {}, status: 'done' } } as unknown as ContentBlock);
const work = (before: string, after: string) => row('assistant', [{ kind: 'text', text: before }, tool(), { kind: 'thinking', text: 'fine' }, { kind: 'text', text: after }]);

const drawn = (list: ChatMessage[]) => collapseRewrites(list).messages.map((m) => m.id);

describe('a report written again', () => {
  it('takes the place of the old one, and the line of the check goes with it', () => {
    const q = person('com\'è messa?'); const a = say(LONG); const h = nudge(); const b = say(SHORT);
    const out = collapseRewrites([q, a, h, b]);
    expect(out.messages.map((m) => m.id)).toEqual([q.id, b.id]);
    const last = out.messages[1]!;
    expect(last.content).toBe(SHORT);
    expect(last.replaced!.map((v) => [v.messageId, v.nudgeId, v.text])).toEqual([[a.id, h.id, LONG]]);
    expect(last.replaced![0]!.nudge.content).toBe('Too long, write it shorter.');
    // A jump to a row that is gone lands on the message that carries it.
    expect(out.carrierById.get(a.id)).toBe(b.id);
    expect(out.carrierById.get(h.id)).toBe(b.id);
  });

  it('leaves the work of the old reply in view, only its report goes', () => {
    const a = work('Controllo la coda.', LONG); const h = nudge(); const b = work('Rimisuro il disco.', SHORT);
    const out = collapseRewrites([a, h, b]);
    expect(out.messages.map((m) => m.id)).toEqual([a.id, b.id]);
    expect(out.messages[0]!.blocks!.map((k) => k.kind)).toEqual(['text', 'tool', 'thinking']);
    expect(out.messages[0]!.content).toBe('Controllo la coda.');
    // The new reply is untouched: its work was never written before.
    expect(out.messages[1]!.blocks).toBe(b.blocks);
    expect(out.carrierById.has(a.id)).toBe(false);
  });

  it('several in a row end in one, with every older wording in order', () => {
    const a = say(LONG); const b = say(SHORT); const c = say(SHORTEST);
    const out = collapseRewrites([a, nudge(), b, nudge(), c]);
    expect(out.messages.map((m) => m.id)).toEqual([c.id]);
    expect(out.messages[0]!.replaced!.map((v) => v.messageId)).toEqual([a.id, b.id]);
    expect(out.carrierById.get(a.id)).toBe(c.id);
    expect(out.carrierById.get(b.id)).toBe(c.id);
  });

  it('gives back the same objects for the same rows, and the same list when nothing is replaced', () => {
    const list = [say(LONG), nudge(), say(SHORT)];
    const first = collapseRewrites(list).messages[0];
    expect(collapseRewrites([...list, person('grazie')]).messages[0]).toBe(first!);
    const plain = [person('ciao'), say('ciao a te')];
    expect(collapseRewrites(plain).messages).toBe(plain);
  });
});

describe('what was not written again stays', () => {
  const all = (list: ChatMessage[]) => expect(drawn(list)).toEqual(list.map((m) => m.id));

  it('a hook that asked for other work', () => all([say(LONG), nudge(), work('Faccio la retrospettiva.', OTHER)]));
  it('a reply that only adds what was missing', () => all([say(LONG), nudge(), say('Fine di tutto: domani mattina verso le dieci, restano due cose.')]));
  it('an empty reply', () => all([say(LONG), nudge(), say('')]));
  it('a reply still being written', () => all([say(LONG), nudge(), say(SHORT, { partial: true })]));
  it('a reply that failed', () => all([say(LONG), nudge(), row('assistant', [{ kind: 'text', text: SHORT }, { kind: 'error', text: 'boom' } as ContentBlock])]));
  it('a row the person wrote, whatever comes after it', () => all([say(LONG), person('Più corto, per favore.'), say(SHORT)]));
  it('an old reply with other branches to switch to', () => all([say(LONG, { siblingCount: 2 }), nudge(), say(SHORT)]));
  it('a link the new one does not repeat', () => all([say(`${LONG}\n\n[Anteprima](https://example.com/prova)`), nudge(), say(SHORT)]));
  it('a command block the new one does not repeat', () => all([say(`${LONG}\n\n\`\`\`bash\nbun run test\n\`\`\``), nudge(), say(SHORT)]));
  it('an attachment line the new one does not repeat', () => all([say(`${LONG}\nMEDIA:/tmp/prova.png`), nudge(), say(SHORT)]));
});

describe('isRewriteOf', () => {
  it('keeps the link, the block and the attachment rule out of the way when they are repeated', () => {
    const extra = '\n\n[Anteprima](https://example.com/prova)\n\n```bash\nbun run test\n```';
    expect(isRewriteOf(LONG + extra, SHORT + extra)).toBe(true);
  });
  it('says nothing about texts too short to compare', () => {
    expect(isRewriteOf('Fatto, puoi chiuderla.', 'Fatto, puoi chiuderla.')).toBe(false);
  });
});
