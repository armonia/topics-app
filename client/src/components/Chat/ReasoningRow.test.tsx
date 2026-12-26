/**
 * The reasoning row is in its final place from the first moment of the turn:
 * partial (even with no text yet) and final render it at the same position,
 * above the answer, so the end of the turn inserts nothing over the text.
 *
 * @covers USAGE-20
 * @covers THINK-07
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageContent } from '../MessageContent';
import { ReasoningRow } from './ReasoningRow';
import { mount, type Harness } from '../../test/reactHarness';
import { ReasoningOriginalButton } from './ReasoningOriginalButton';
import { rememberReasoningTranslation, resetReasoningTranslations, toggleReasoningOriginal } from '../../state/reasoningTranslations';

const render = (partial: boolean, thinking: string) =>
  renderToStaticMarkup(
    <MessageContent
      role="assistant"
      content="The answer"
      partial={partial}
      blocks={[
        { kind: 'thinking', text: thinking },
        { kind: 'text', text: 'The answer' },
      ]}
      messageId="m1"
    />,
  );

describe('ReasoningRow across partial and final', () => {
  test('the row is above the answer both while partial (even empty) and when final', () => {
    for (const html of [render(true, ''), render(true, 'abc'), render(false, 'abc')]) {
      const row = html.indexOf('data-testid="reasoning-row"');
      expect(row).toBeGreaterThan(-1);
      expect(row).toBeLessThan(html.indexOf('The answer'));
    }
  });
  test('the blank lines the model ends its thinking with leave no empty space under the text', () => {
    // Every summarized thinking block arrives ending in "\n\n"; under
    // white-space: pre-wrap those are two empty lines at the bottom of the body.
    // Still thinking (no answer yet), so the body is open.
    const html = renderToStaticMarkup(
      <MessageContent
        role="assistant"
        content=""
        partial
        blocks={[{ kind: 'thinking', text: 'Checking the test first.\n\n' }]}
        messageId="m-trail"
      />,
    );
    expect(html).toContain('data-testid="reasoning-body"');
    expect(html).toMatch(/Checking the test first\.<\/div>/);
  });
  test('a final message with no reasoning draws no row', () => {
    expect(render(false, '')).not.toContain('reasoning-row');
  });

  test('a reserved row between the tools keeps its place when the turn ends', () => {
    // Live: the thinking block opened (empty) before the tool and the answer.
    // Final: the same block now carries its text. Same order, no insertion.
    const tool = { id: 't1', name: 'Bash', args: { command: 'sleep 12' }, status: 'success' as const };
    const withBlocks = (partial: boolean, thinking: string) =>
      renderToStaticMarkup(
        <MessageContent
          role="assistant"
          content="The answer"
          partial={partial}
          toolCalls={[tool]}
          blocks={[
            { kind: 'thinking', text: thinking },
            { kind: 'tool', toolCall: tool },
            { kind: 'text', text: 'The answer' },
          ]}
          messageId="m2"
        />,
      );
    const order = (html: string) => [html.indexOf('reasoning-row'), html.indexOf('tool-call'), html.indexOf('The answer')];
    const live = order(withBlocks(true, ''));
    const final = order(withBlocks(false, 'abc'));
    expect(live[0]).toBeGreaterThan(-1);
    expect(final[0]).toBeGreaterThan(-1);
    expect([...live].sort((a, b) => a - b)).toEqual(live);
    expect([...final].sort((a, b) => a - b)).toEqual(final);
  });

  test('open while the model is thinking, and still open once the thinking is over', () => {
    const only = (partial: boolean) =>
      renderToStaticMarkup(
        <MessageContent role="assistant" content="" partial={partial} blocks={[{ kind: 'thinking', text: 'pondering' }]} messageId="m3" />,
      );
    expect(only(true)).toContain('data-testid="reasoning-body"');
    expect(only(true)).toContain('pondering');
    // The answer has started, and the turn has ended: the reasoning stays on screen.
    expect(render(true, 'abc')).toContain('data-testid="reasoning-body"');
    expect(render(false, 'abc')).toContain('data-testid="reasoning-body"');
  });

  test('plain muted text: no header, no icon, no rule, no height cap', () => {
    for (const partial of [true, false]) {
      const html = renderToStaticMarkup(<ReasoningRow content="pondering" partial={partial} messageId="m4" />);
      expect(html).not.toContain('<button');
      expect(html).not.toContain('<svg');
      expect(html).not.toContain('border-l');
      expect(html).not.toContain('max-h-');
      expect(html).not.toMatch(/overflow-(hidden|auto|y-|x-)/);
      expect(html).toContain('text-app-text-muted');
      // The name of the block is for screen readers only.
      expect(html).toContain('aria-label="Ragionamento"');
      expect(html).not.toContain('>Ragionamento<');
    }
  });
});

describe('ReasoningRow with a translation', () => {
  const ONE = 'First I need to read the failing test and see what it expects.';
  const TWO = 'Then I will check the migration file.';

  // The reasoning is the last block and still live, so the row is open and its body drawn.
  const live = (thinking: string) =>
    renderToStaticMarkup(
      <MessageContent role="assistant" content="" partial blocks={[{ kind: 'thinking', text: thinking }]} messageId="m3" />,
    );

  test('with no translation the row shows the text as written', () => {
    resetReasoningTranslations();
    const html = live(`${ONE} ${TWO}`);
    expect(html).toContain(ONE);
    expect(html).not.toContain('reasoning-original-toggle');
    expect(html).not.toContain('data-translated');
  });

  test('a translated sentence replaces its original; the menu control switches back', () => {
    resetReasoningTranslations();
    rememberReasoningTranslation(ONE, 'Prima devo leggere il test che fallisce.');
    const html = live(`${ONE} ${TWO}`);
    expect(html).toContain('Prima devo leggere il test che fallisce.');
    expect(html).not.toContain(ONE);
    // The sentence not translated yet stays as the model wrote it.
    expect(html).toContain(TWO);
    expect(html).toContain('data-translated="true"');
    const button = () => renderToStaticMarkup(<ReasoningOriginalButton messageId="m3" texts={[`${ONE} ${TWO}`]} className="" />);
    expect(button()).toContain('reasoning-original-toggle');
    toggleReasoningOriginal('m3');
    expect(live(`${ONE} ${TWO}`)).toContain(ONE);
    expect(button()).toContain('aria-pressed="true"');
    resetReasoningTranslations();
  });
});

describe('ReasoningRow asks for a translation only where it can be seen', () => {
  // No DOM in this project: the observer is a fake the test drives, and the
  // body element is handed to the row's own ref, as React would on commit.
  type Watch = { el: object; callback: IntersectionObserverCallback; on: boolean };
  let watches: Watch[] = [];
  class FakeIntersectionObserver {
    private watch: Watch | null = null;
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(el: object) {
      this.watch = { el, callback: this.callback, on: true };
      watches.push(this.watch);
    }
    disconnect() {
      if (this.watch) this.watch.on = false;
    }
  }
  const show = (el: object, isIntersecting: boolean) => {
    for (const w of watches) {
      if (w.el === el && w.on) w.callback([{ isIntersecting } as IntersectionObserverEntry], w as unknown as IntersectionObserver);
    }
  };

  const sent: string[] = [];
  const answers: Array<() => void> = [];
  const realFetch = globalThis.fetch;
  const realObserver = globalThis.IntersectionObserver;
  beforeEach(() => {
    watches = [];
    sent.length = 0;
    answers.length = 0;
    resetReasoningTranslations();
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return new Promise<Response>((resolve) => {
        answers.push(() => resolve(new Response(JSON.stringify({ available: true, sentences: [] }), { status: 200 })));
      });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.IntersectionObserver = realObserver;
    resetReasoningTranslations();
  });

  const block = (n: number) => `Block ${n}: first I need to read the failing test and see what it expects.`;

  /** Mounts a settled row and gives its open body an element, the way a commit would. */
  function mountRow(content: string): { harness: Harness; body: object } {
    const harness = mount(<ReasoningRow content={content} messageId={`m-${content.length}`} />);
    const host = harness.last().hosts.find((h) => h.props['data-testid'] === 'reasoning-body');
    if (!host) throw new Error('a settled row is open: its body must be drawn');
    const body = { parentElement: null };
    (host.props.ref as (el: unknown) => void)(body);
    return { harness, body };
  }

  test('settled rows mounted off screen ask for nothing; the one that comes on screen asks', () => {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => mountRow(block(n)));
    // Mounted and observed, not yet reported: nothing asked at mount.
    expect(watches.length).toBe(8);
    expect(sent).toEqual([]);
    for (const row of rows) show(row.body, false);
    expect(sent).toEqual([]);
    // The same row, seen: now it asks, so the zero above is the gate and not a dead row.
    show(rows[3]!.body, true);
    expect(sent).toEqual([block(4)]);
    for (const row of rows) row.harness.unmount();
  });

  test('a row unmounted while its ask waits in the queue never sends it', async () => {
    const a = mountRow(block(1));
    const b = mountRow(block(2));
    show(a.body, true);
    show(b.body, true);
    // One ask at a time: the second waits behind the first.
    expect(sent).toEqual([block(1)]);
    b.harness.unmount();
    answers.shift()?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sent).toEqual([block(1)]);
    a.harness.unmount();
  });
});
