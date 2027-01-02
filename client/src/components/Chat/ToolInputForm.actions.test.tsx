/**
 * The saving-phase panel is two buttons, not a form.
 *
 * Rendered with `renderToStaticMarkup` (no DOM in this repo): the structure and
 * class contract is checked here; the click is checked through the pure
 * `actionsAnswer` the button handler sends, and the visible behaviour in the
 * e2e spec.
 *
 * @covers USAGE-34
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCall, UserInputSchema } from '../../types';
import { ToolCallRow } from './ToolCallRow';
import { actionsAnswer } from '../../../../shared/plan-decision';
import { AskCommand, AskError } from './AskCommand';
import { approvable, type Approval } from './askSignature';
import { ToolInputForm } from './ToolInputForm';
import { ARIA_MOD_ENTER } from '../../lib/shortcutLabel';

const QUESTION = 'Fase risparmio fino a dom 06/12 10:30: Giochi è un progetto non lavorativo. Procedo comunque?';
const schema: UserInputSchema = {
  kind: 'questions',
  questions: [{
    question: QUESTION,
    header: 'Fase risparmio',
    actions: true,
    options: [
      { label: 'Procedi', description: 'Avvia il turno con il tuo messaggio.' },
      { label: 'Lascia per dopo il reset', description: 'Il messaggio resta in attesa.' },
    ],
  }],
};

const render = () => renderToStaticMarkup(createElement(ToolInputForm, {
  schema, toolCallId: 'saving-1', onSubmit: async () => {},
}));

describe('ToolInputForm, actions variant', () => {
  test('two real buttons, the first primary, each with its description', () => {
    const html = render();
    expect(html.match(/<button /g)?.length).toBe(2);
    expect(html).toContain('type="button"');
    expect(html).toContain('>Procedi<');
    expect(html).toContain('>Lascia per dopo il reset<');
    expect(html).toContain('Avvia il turno con il tuo messaggio.');
    expect(html).toContain('Il messaggio resta in attesa.');
    // First = primary token, second = quiet outline.
    const [first, second] = html.split('data-testid="ask-action-');
    void first;
    expect(second).toContain('bg-primary');
    expect(html.split('data-testid="ask-action-1"')[1]).toContain('bg-black/[0.05]');
    // Finger-sized stacked; columns follow the panel width, not the screen.
    expect(html).toContain('min-h-11');
    expect(html).toContain('minmax(12rem,1fr)');
    expect(html).toContain('text-amber-700');
  });

  test('no radio, no «Altro», no text field, no send button, no «agent waits» label', () => {
    const html = render();
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('ask-submit');
    expect(html).not.toContain('Altro');
    expect(html).not.toContain('Invia');
    expect(html).not.toContain("L'agente attende");
    expect(html).not.toContain('AGENTE');
    // The eyebrow is the header, uppercased by CSS.
    expect(html).toContain('>Fase risparmio<');
    expect(html).toContain('uppercase');
    expect(html).toContain(QUESTION);
  });

  test('an action that approves a card or switches a job on says it takes the modifier (ASK-16)', () => {
    const shortcuts = (ids: Partial<{ approve_task_ids: string[]; enable_job_ids: string[] }>) => {
      const item = schema.questions[0]!;
      const freeing: UserInputSchema = { kind: 'questions', questions: [{ ...item, options: [{ ...item.options[0]!, ...ids }, item.options[1]!] }] };
      const html = renderToStaticMarkup(createElement(ToolInputForm, { schema: freeing, toolCallId: 'saving-1', onSubmit: async () => {} }));
      return [...html.matchAll(/aria-keyshortcuts="([^"]+)"/g)].map((m) => m[1]);
    };
    expect(shortcuts({})).toEqual(['1', '2']);
    expect(shortcuts({ approve_task_ids: ['a1b2c3d4'] })).toEqual([ARIA_MOD_ENTER, ARIA_MOD_ENTER]);
    expect(shortcuts({ enable_job_ids: ['e5f6a7b8'] })).toEqual([ARIA_MOD_ENTER, ARIA_MOD_ENTER]);
  });

  /** @covers AGENT-PERMIT-01 */
  test('the command an option approves is on the panel whole, with its folder, before the click', () => {
    const command = `rm -rf ${'/a/very/long/path'.repeat(40)}\n  ls  "<b>"`;
    const html = renderToStaticMarkup(createElement(ToolInputForm, {
      schema: { kind: 'questions', questions: [{ question: 'Delete?', options: [{ label: 'Yes', approve_command: command, approve_command_cwd: '/work/here' }, { label: 'No' }] }] },
      toolCallId: 'c', onSubmit: async () => {},
    }));
    const shown = [...html.matchAll(/<code class="([^"]*)">([^<]*)<\/code>/g)].map((m) => [m[1], m[2]]);
    const whole = 'block whitespace-pre-wrap break-all';
    expect(shown).toEqual([[whole, '/work/here'], [whole, command.replace('<', '&lt;').replace('>', '&gt;').replaceAll('"', '&quot;')]]);
  });

  /** @covers AGENT-PERMIT-01 */
  test('the panel says before the click that this device cannot sign, and after it how to go on', () => {
    const shown = (signs: boolean | undefined) => renderToStaticMarkup(createElement(AskCommand, { command: 'ls', approval: signs === undefined ? undefined : { signs, hosts: [] } }));
    expect(shown(false)).toContain('ask-cannot-sign');
    expect(shown(true)).not.toContain('ask-cannot-sign');
    expect(shown(undefined)).not.toContain('ask-cannot-sign');
    const refused = renderToStaticMarkup(createElement(AskError, { text: 'person_only', onPlain: () => {} }));
    expect(refused).toContain('ask-send-plain');
    expect(refused).not.toContain('person_only');
    const failed = renderToStaticMarkup(createElement(AskError, { text: 'offline' }));
    expect(failed).toContain('offline');
    expect(failed).not.toContain('<button');
  });

  /** @covers AGENT-PERMIT-01 */
  test('an ssh shows where it lands, and one that can lead elsewhere is not in the answer', () => {
    const [box, away, unread] = ["ssh box 'ls /a'", "ssh away 'ls /a'", "ssh unread 'ls /a'"] as const;
    const approval: Approval = { signs: true, hosts: [{ command: box, host: '10.9.8.7', user: 'root', port: '2222' }, { command: away, refused: 'proxy' }] };
    const shown = (command: string) => renderToStaticMarkup(createElement(AskCommand, { command, approval }));
    for (const part of ['10.9.8.7', 'root', '2222']) expect(shown(box)).toContain(part);
    for (const command of [away, unread]) {
      expect(shown(command)).toContain('ask-command-host');
      expect(shown(command)).not.toContain('10.9.8.7');
    }
    expect(shown('ls /a')).not.toContain('ask-command-host');
    expect(approvable(approval, [box, away, unread, 'ls /a', undefined])).toEqual({ approves: [box, 'ls /a'], lands: ['root@10.9.8.7:2222'] });
    expect(approvable({ ...approval, signs: false }, [box, 'ls /a'])).toEqual({ approves: [], lands: [] });
  });

  test('a click sends the label keyed by the question', () => {
    expect(actionsAnswer(QUESTION, 'Procedi')).toEqual({
      kind: 'questions', answers: { [QUESTION]: 'Procedi' }, submittedAt: '',
    });
  });

  test('a normal single question keeps its form (radios, «Altro»)', () => {
    const normal: UserInputSchema = {
      kind: 'questions',
      questions: [{ question: 'Quale?', header: 'Q', options: [{ label: 'A' }, { label: 'B' }] }],
    };
    const html = renderToStaticMarkup(createElement(ToolInputForm, { schema: normal, toolCallId: 'n', onSubmit: async () => {} }));
    expect(html).toContain('type="radio"');
    expect(html).toContain('ask-submit');
  });
});

describe('ToolCallRow, actions variant', () => {
  const panel = (extra: Partial<ToolCall>): ToolCall => ({
    id: 'saving-1',
    name: 'mcp__topics__ask_user_question',
    args: {},
    status: 'waiting_for_input',
    userInputSchema: schema,
    ...extra,
  });

  test('waiting: no technical row, no asker-gone footer even with askerGone', () => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: panel({ askerGone: true }), sessionKey: 's' }));
    expect(html).toContain('data-variant="actions"');
    expect(html).toContain('data-testid="ask-action-0"');
    expect(html).not.toContain('AskUserQuestion');
    expect(html).not.toContain('tool-call-name');
    expect(html).not.toContain('question-asker-gone');
    expect(html).not.toContain('Il turno che');
  });

  test('answered: one quiet line, eyebrow and the choice, no tool name', () => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, {
      toolCall: panel({
        status: 'success',
        userResponse: { kind: 'questions', answers: { [QUESTION]: 'Procedi' }, submittedAt: '2026-12-06T09:00:00.000Z' },
      }),
      sessionKey: 's',
    }));
    expect(html).toContain('data-testid="actions-recap-saving-1"');
    expect(html).toContain('Fase risparmio');
    expect(html).toContain('Procedi');
    expect(html).not.toContain('AskUserQuestion');
    expect(html).not.toContain('tool-call-name');
    expect(html).not.toContain('↳');
    expect(html).not.toContain('<button');
  });
});
