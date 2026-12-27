/**
 * The free answer to an open question is a draft: it was typed, the app
 * restarted, it was gone (card 4fb2a2b4).
 *
 * Real component, mounted through `test/reactHarness`; `localStorage` is a map
 * that outlives the mounts, as the browser's one outlives a reload.
 *
 * @covers OPENQ-13
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { OpenQuestionAnswer } from './OpenQuestionAnswer';
import { setChatOpenQuestions } from '../../state/openQuestionsAll';
import { mount, type Harness } from '../../test/reactHarness';
import type { OpenQuestion } from '../../types';

const disk = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() { return disk.size; },
      key: (i: number) => [...disk.keys()][i] ?? null,
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => { disk.set(k, String(v)); },
      removeItem: (k: string) => { disk.delete(k); },
    },
  });
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

const question = (id: string, topicId = 'topic-draft') =>
  ({ id, topicId, question: 'How should we name it?', options: [] }) as unknown as OpenQuestion;

const field = (h: Harness) => h.last().hosts.find((n) => n.props['data-testid'] === 'open-question-other')!.props as {
  value: string;
  onChange: (e: { target: { value: string } }) => void;
  onKeyDown: (e: unknown) => void;
};
const type = (h: Harness, text: string) => field(h).onChange({ target: { value: text } });
const enter = async (h: Harness) => {
  field(h).onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  await new Promise((r) => setTimeout(r, 0));
};
const stored = (text: string) => [...disk.values()].some((v) => v.includes(text));
const delivered = async () => {};
const refused = async () => { throw new Error('not sent'); };

describe('the free answer to an open question', () => {
  test('is still there after the field is unmounted and mounted again', () => {
    const q = question('q-remount');
    const first = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    type(first, 'half an answer');
    first.unmount();
    expect(stored('half an answer')).toBe(true);
    const again = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    expect(field(again).value).toBe('half an answer');
  });

  test('is the same in two places showing the same question', () => {
    const q = question('q-twice');
    const strip = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    const bell = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    type(strip, 'typed in the strip');
    expect(field(bell).value).toBe('typed in the strip');
  });

  test('stays when the send fails', async () => {
    const h = mount(<OpenQuestionAnswer question={question('q-refused')} onAnswer={refused} />);
    type(h, 'do not lose me');
    await enter(h);
    expect(field(h).value).toBe('do not lose me');
    expect(stored('do not lose me')).toBe(true);
  });

  test('leaves once the send is confirmed', async () => {
    const h = mount(<OpenQuestionAnswer question={question('q-sent')} onAnswer={delivered} />);
    type(h, 'gone once sent');
    expect(stored('gone once sent')).toBe(true);
    await enter(h);
    expect(field(h).value).toBe('');
    expect(stored('gone once sent')).toBe(false);
  });

  test('never writes a password, and still shows it in both places', () => {
    const q = { ...question('q-password'), question: 'What is the admin password?' };
    const strip = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    const bell = mount(<OpenQuestionAnswer question={q} onAnswer={delivered} />);
    type(strip, 'correct horse');
    expect(field(bell).value).toBe('correct horse');
    expect(stored('correct horse')).toBe(false);
  });

  test('leaves no draft behind once the question is withdrawn or answered', () => {
    const h = mount(<OpenQuestionAnswer question={question('q-withdrawn', 'topic-closed')} onAnswer={delivered} />);
    type(h, 'for a question that goes away');
    expect(stored('for a question that goes away')).toBe(true);
    setChatOpenQuestions('topic-closed', []);
    expect(stored('for a question that goes away')).toBe(false);
  });
});
