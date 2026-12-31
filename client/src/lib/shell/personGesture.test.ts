/**
 * Who says "the person just asked for this". The reserved writes the person makes carry `personGesture`; the
 * writes the app makes by itself do not, so a refusal of theirs can never ask for a signature.
 *
 * @covers PERSON-GESTURE-01
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { topicsApi, chatApi } from '../apiChat';
import { connectionsApi } from '../apiConnections';
import { appSettingsApi, projectsApi } from '../apiSystem';
import { boardApi } from '../board';
import { moveChatRequest, setMoveGrant } from '../chatMove';
import { pushOutputLanguage } from '../i18n';
import { scheduledCardsApi } from '../scheduledCards';
import { scheduledJobsApi, sendJobCommand } from '../scheduledJobs';
import type { GestureInit } from './personGesture';

const realFetch = globalThis.fetch;
let sent: GestureInit[] = [];
beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: GestureInit) => {
    sent.push(init ?? {});
    return new Response('{"settings":{}}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const GESTURE = { personGesture: true } as const;
/** The client's side of every route the server reserves to the person (PERSON-SIG-01). */
const GESTURES: Record<string, () => Promise<unknown>> = {
  'autonomy of a chat': () => topicsApi.update('t', { autonomyLevel: 'yolo' }, GESTURE),
  'policy of a chat': () => topicsApi.update('t', { permissionPolicy: null }, GESTURE),
  'policy of a project': () => projectsApi.update('p', { permissionPolicy: 'yolo' }),
  'permission answer': () => chatApi.permissionResponse('s', 'c', 'allow_always'),
  'answer to a question': () => chatApi.toolResponse('s', 'c', { kind: 'questions', answers: {} } as never),
  'agent guard in the settings': () => appSettingsApi.update({ codexApprovalMode: 'full-access' } as never),
  'connection request': () => connectionsApi.answer('r', 'approve'),
  'delegated ok of a board': () => boardApi.updateSettings('p', { delegateSightOk: true }),
  'scheduled job, created': () => scheduledJobsApi.create({} as never),
  'scheduled job, deleted': () => scheduledJobsApi.remove('j'),
  'scheduled job, switched on': () => scheduledJobsApi.update('j', { enabled: true }, 'v'),
  'scheduled job, run now': () => scheduledJobsApi.runNow('j', 'v'),
  'workflow step, approved': () => scheduledJobsApi.answerStep('j', 'r', 1, 'approve'),
  'chat moved': () => moveChatRequest('t', { parent: null }),
  'chat allowed to move others': () => setMoveGrant('s', true),
};

/** Writes that leave with nobody asking for them. */
const AUTOMATIC: Record<string, () => Promise<unknown>> = {
  'a chat updated after its birth': () => topicsApi.update('t', { autonomyLevel: 'yolo' }),
  'first run recorded': () => appSettingsApi.update({ firstRunDoneAt: 'now' }),
  'language realigned': () => pushOutputLanguage('it'),
};

/** What the person asks for and a click is enough for (PERSON-SIG-16): marked as the interface's, never signed. */
const ONE_CLICK: Record<string, () => Promise<unknown>> = {
  'scheduled card, edited': () => scheduledCardsApi.update('p', 's', {} as never),
  'job of the other scheduler, switched on': () => sendJobCommand('j', { kind: 'enable', on: true }),
  'job of the other scheduler, run now': () => sendJobCommand('j', { kind: 'run' }),
};

describe('personGesture on the calls', () => {
  for (const [name, call] of Object.entries(ONE_CLICK)) {
    test(`one click, no signature: ${name}`, async () => {
      await call();
      expect(sent.map((i) => [i.personGesture, new Headers(i.headers).get('X-Topics-Action-Origin')])).toEqual([[undefined, 'interface']]);
    });
  }
  for (const [name, call] of Object.entries(GESTURES)) {
    test(`asked by the person: ${name}`, async () => {
      await call();
      expect(sent.map((i) => i.personGesture)).toEqual([true]);
    });
  }
  for (const [name, call] of Object.entries(AUTOMATIC)) {
    test(`sent by the app: ${name}`, async () => {
      await call();
      expect(sent.map((i) => i.personGesture)).toEqual([undefined]);
    });
  }
});
