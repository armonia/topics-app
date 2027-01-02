/**
 * @covers ASK-08
 */
import { describe, expect, test } from 'bun:test';
import { answerFromText, canAnswerWithText, findDeckAsk, findPendingAsk, type PendingAsk } from './pendingAsk';
import type { ChatMessage, ToolCall } from '../types';

function assistant(tools: ToolCall[], extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `m-${tools.map((t) => t.id).join('-') || 'empty'}`,
    role: 'assistant',
    content: '',
    timestamp: '2026-08-03T20:00:00.000Z',
    toolCalls: tools,
    blocks: tools.map((toolCall) => ({ kind: 'tool' as const, toolCall })),
    ...extra,
  };
}

const asking: ToolCall = {
  id: 'toolu_ask',
  name: 'mcp__topics__ask_user_question',
  args: {},
  status: 'waiting_for_input',
  userInputSchema: {
    kind: 'questions',
    questions: [{ question: 'Quale strada?', header: 'Strada', options: [{ label: 'A' }, { label: 'B' }] }],
  },
};

describe('findPendingAsk', () => {
  test('trova la domanda aperta sull’ultimo messaggio assistant', () => {
    const found = findPendingAsk([assistant([asking])]);
    expect(found?.toolCallId).toBe('toolu_ask');
    expect(found?.toolName).toBe('mcp__topics__ask_user_question');
  });

  test('looks past a background notice: a service line, not a turn', () => {
    const notice = { id: 'n1', role: 'assistant' as const, content: 'Background work closed…', timestamp: '2026-08-03T20:01:00.000Z',
      blocks: [{ kind: 'background-notice' as const, event: 'closed' as const, tasks: ['sleep 600'], text: 'Background work closed…' }] };
    expect(findPendingAsk([assistant([asking]), notice])?.toolCallId).toBe('toolu_ask');
  });

  test('ignora un waiting_for_input rimasto appeso in un turno PRECEDENTE', () => {
    // È il fantasma di uno stream perso: il processo dall'altra parte non c'è
    // più, e mandargli una risposta la farebbe sparire nel nulla.
    const msgs = [
      assistant([asking]),
      { id: 'u1', role: 'user' as const, content: 'altro', timestamp: '2026-08-03T20:01:00.000Z' },
      assistant([{ ...asking, id: 'toolu_done', status: 'success' }]),
    ];
    expect(findPendingAsk(msgs)).toBeNull();
  });

  test('senza schema non è una domanda rispondibile', () => {
    expect(findPendingAsk([assistant([{ ...asking, userInputSchema: undefined }])])).toBeNull();
  });

  test('legge anche il vecchio secchio toolCalls, senza timeline blocks', () => {
    const msg = assistant([asking]);
    expect(findPendingAsk([{ ...msg, blocks: undefined }])?.toolCallId).toBe('toolu_ask');
  });

  test('niente messaggi, o ultimo messaggio dell’umano ⇒ nessuna domanda', () => {
    expect(findPendingAsk([])).toBeNull();
    expect(findPendingAsk(undefined)).toBeNull();
    expect(
      findPendingAsk([{ id: 'u', role: 'user', content: 'ciao', timestamp: '2026-08-03T20:00:00.000Z' }]),
    ).toBeNull();
  });
});

describe('answerFromText', () => {
  const oneQuestion: PendingAsk = {
    toolCallId: 't',
    toolName: 'ask',
    schema: {
      kind: 'questions',
      questions: [{ question: 'Quale strada?', header: 'S', options: [{ label: 'A' }] }],
    },
  };

  test('una sola domanda ⇒ il testo è la risposta, verbatim', () => {
    const r = answerFromText(oneQuestion, '  il secondo, quello dei bug  ');
    expect(r).toEqual({
      kind: 'questions',
      answers: { 'Quale strada?': 'il secondo, quello dei bug' },
      submittedAt: expect.any(String),
    });
  });

  // @covers OPENQ-09
  test('the answer to a pinned question is not the answer to the ask in front of it', () => {
    const ask = { toolCallId: 't', toolName: 'ask', schema: { kind: 'questions' as const, questions: [{ question: 'Which?', header: 'W', options: [] }] } };
    expect(answerFromText(ask as never, 'Answer to open question aaaaaaaa «Room?»: the big one')).toBeNull();
    expect(answerFromText(ask as never, 'the big one')).not.toBeNull();
  });

  test('non prova ad agganciare il testo a un’opzione', () => {
    // Rispondere «A» quando l'umano ha scritto «boh, la prima» sarebbe un
    // indovinello: chi interpreta la prosa è il modello, non questa funzione.
    const r = answerFromText(oneQuestion, 'boh, la prima');
    expect(r).toMatchObject({ answers: { 'Quale strada?': 'boh, la prima' } });
  });

  test('testo vuoto non è una risposta', () => {
    expect(answerFromText(oneQuestion, '   ')).toBeNull();
  });

  test('più domande ⇒ resta il pannello', () => {
    const multi: PendingAsk = {
      toolCallId: 't',
      toolName: 'ask',
      schema: {
        kind: 'questions',
        questions: [
          { question: 'Prima?', header: 'A', options: [{ label: 'x' }] },
          { question: 'Seconda?', header: 'B', options: [{ label: 'y' }] },
        ],
      },
    };
    expect(answerFromText(multi, 'sì')).toBeNull();
  });

  test('elicitation ⇒ resta il pannello, la prosa non riempie uno schema JSON', () => {
    const elicit: PendingAsk = {
      toolCallId: 't',
      toolName: 'ask',
      schema: { kind: 'elicitation', requestedSchema: { type: 'object' } },
    };
    expect(answerFromText(elicit, 'qualcosa')).toBeNull();
  });

  test('raw ⇒ il testo passa così com’è', () => {
    const raw: PendingAsk = { toolCallId: 't', toolName: 'ask', schema: { kind: 'raw', rawInput: null } };
    expect(answerFromText(raw, 'ciao')).toMatchObject({ kind: 'raw', text: 'ciao' });
  });
});

describe('la scelta su un piano non si risponde scrivendo', () => {
  // Fra due opzioni esatte, «vai» o «no direi» sono un indovinello — e
  // indovinare male esegue un piano che volevi rifiutare. Il gesto è il
  // bottone; il composer non deve promettere il contrario.
  const planAsk: PendingAsk = {
    toolCallId: 'toolu_plan',
    toolName: 'Write',
    schema: {
      kind: 'questions',
      questions: [{
        question: 'Approvo questo piano?',
        header: 'Piano',
        options: [{ label: 'Approva ed esegui' }, { label: 'Rifiuta e riprova' }],
      }],
    },
  };

  test('answerFromText si tira indietro', () => {
    expect(answerFromText(planAsk, 'sì vai')).toBeNull();
    expect(answerFromText(planAsk, 'Approva ed esegui')).toBeNull();
  });

  test('una domanda normale a una voce resta rispondibile a parole', () => {
    const normale: PendingAsk = {
      toolCallId: 't', toolName: 'x',
      schema: { kind: 'questions', questions: [{ question: 'Quale runtime?', header: 'R', options: [{ label: 'Bun' }] }] },
    };
    expect(answerFromText(normale, 'Bun')).not.toBeNull();
  });
});

describe('the saving-phase panel is not an open ask', () => {
  // Nothing is in flight behind it: a typed word is a normal message (the
  // server reads «procedi»), and the composer must not queue it or promise to
  // answer a question.
  const panelCall: ToolCall = {
    id: 'saving-1',
    name: 'mcp__topics__ask_user_question',
    args: {},
    status: 'waiting_for_input',
    userInputSchema: {
      kind: 'questions',
      questions: [{
        question: 'Procedo comunque?', header: 'Fase risparmio', actions: true,
        options: [{ label: 'Procedi' }, { label: 'Lascia per dopo il reset' }],
      }],
    },
  };

  test('findPendingAsk skips it, so the composer and the send queue ignore it', () => {
    expect(findPendingAsk([assistant([panelCall])])).toBeNull();
  });

  test('answerFromText refuses it even when the ask is built by hand', () => {
    const ask: PendingAsk = { toolCallId: 'saving-1', toolName: panelCall.name, schema: panelCall.userInputSchema! };
    expect(answerFromText(ask, 'procedi')).toBeNull();
    expect(canAnswerWithText(ask)).toBe(false);
  });

  test('a real question next to it is still found', () => {
    expect(findPendingAsk([assistant([asking, panelCall])])?.toolCallId).toBe('toolu_ask');
  });
});

describe('findDeckAsk', () => {
  test('a complete question goes to the deck', () => {
    expect(findDeckAsk([assistant([asking])])?.toolCallId).toBe('toolu_ask');
  });

  test('a question still missing its text waits, so the card never redraws', () => {
    const partial: ToolCall = { ...asking, userInputSchema: { kind: 'questions', questions: [{ question: '', header: '', options: [] }] } };
    expect(findDeckAsk([assistant([partial])])).toBeNull();
  });

  test('a plan approval or an elicitation stays in the transcript', () => {
    const elicitation: ToolCall = { ...asking, userInputSchema: { kind: 'elicitation', requestedSchema: {} } as never };
    expect(findDeckAsk([assistant([elicitation])])).toBeNull();
  });
});
