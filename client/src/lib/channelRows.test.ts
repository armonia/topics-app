/** @covers AGENTS-ONE-DOOR-03 */
import { describe, expect, test } from 'bun:test';
import { channelRows, groupChannels } from './channelRows';
import type { Agent } from '../state/agentRegistry';

const chat = (over: object) => ({ channel: 'discord', chat: '1', account: 'main', active: true, mention: false, senders: [], denied: [], hasSystem: false, system: '', routed: false, twoAgents: false, followedBy: ['ada'], ...over });
const agents = [{ id: 'ada', name: 'Ada', chats: [chat({ chat: '*' }), chat({ chat: '900' }), chat({ chat: '901', active: false }), chat({ chat: '39', channel: 'whatsapp' })] }] as unknown as Agent[];
const turn = (over: object) => ({ agent: 'ada', channel: 'discord', chat: '900', title: '#launch', state: 'done' as const, created: 5, error: null, text: 'Is it ready?', sender: 'Mia', ...over });
const rows = channelRows({ agents, titles: { '900': '#launch', '901': '#bugs' }, places: { '900': { server: 'Studio' }, '900:7': { thread: 'Prices' } }, projects: [{ id: 'p', name: 'Harbor', channelChats: ['900'] }], turns: [turn({ state: 'working', created: 9 }), turn({})] });

describe('the channels, by project', () => {
  test('a row says where it is, who answers, its project, its threads and its last message', () => {
    expect(rows[0]).toMatchObject({ chat: '900', name: '#launch', place: 'Studio', agent: 'Ada', projectId: 'p', threads: [{ id: '7', label: 'Prices' }], last: { created: 9, text: 'Is it ready?' } });
    expect(rows.map((r) => r.chat)).not.toContain('*');
  });
  test('the project ones first, then what has none; a chat with no title is a private one', () => {
    expect(groupChannels(rows).map((g) => [g.name, g.rows.map((r) => r.chat)])).toEqual([['Harbor', ['900']], [null, ['901', '39']]]);
    expect(rows.find((r) => r.chat === '39')!.name).toBeNull();
  });
});
