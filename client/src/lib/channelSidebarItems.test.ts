/**
 * The channels among a project's rows.
 *
 * @covers CHANNEL-ROW-01
 * @covers CHANNEL-ROW-03
 */
import { expect, test } from 'bun:test';
import type { Topic } from '../types';
import type { ChannelColumnRow } from '../../../shared/channel-column';
import { buildSidebarItems, filterSidebarItems, groupSidebarItemsByState } from './buildSidebarItems';
import { channelsByProject } from './channelColumn';

const SITE = '/w/site';
const row = (chat: string, over: Partial<ChannelColumnRow> = {}): ChannelColumnRow => ({ projectPath: SITE, chat, service: 'discord', name: `#${chat}`, last: 100, state: null, arrivals: [], down: false, why: null, ...over });
const chatTopic = { id: 't1', name: 'Prezzi', projectPath: SITE, sessionKey: 'topic:t1', createdAt: new Date(20).toISOString(), updatedAt: new Date(30).toISOString() } as unknown as Topic;

function build(rows: ChannelColumnRow[], reads: Record<string, number> = {}, topics: Record<string, Topic> = {}, openPanels: string[] = []) {
  return buildSidebarItems({
    topics, workspaceProjects: [], terminalSessions: [], browserContexts: [], showArchived: false, openPanels, projectOpenPanes: { [SITE]: openPanels.map((id) => `chat:${id}`) }, attention: new Map(), channels: channelsByProject(rows, reads),
  } as unknown as Parameters<typeof buildSidebarItems>[0]);
}

test('no channel linked: the column is what it was', () => {
  expect(build([])).toEqual([]);
});

test('a project with a channel is in the column, and the channel is one of its rows', () => {
  const [project] = build([row('a')]);
  expect(project).toMatchObject({ type: 'project', projectPath: SITE, notificationCount: 0, lastActivity: 100 });
  expect(project!.children!.map((c) => [c.id, c.type, c.name])).toEqual([['channel:a', 'channel', '#a']]);
});

test('channels stand before the chats, by what is new, then by time', () => {
  const [project] = build([row('old', { last: 10 }), row('new', { last: 25, arrivals: [25] })], { old: 10, new: 20 }, { t1: chatTopic }, ['t1']);
  expect(project!.children!.map((c) => c.name)).toEqual(['#new', '#old', 'Prezzi']);
});

test('the project counts one for each channel with news, not its messages', () => {
  const [project] = build([row('a', { arrivals: [10, 20, 30] }), row('b', { arrivals: [40] }), row('c')], { a: 5, b: 5, c: 100 });
  expect(project!.children!.map((c) => c.notificationCount).sort()).toEqual([0, 1, 3]);
  expect(project).toMatchObject({ notificationCount: 2, litSince: 40 });
});

test('a channel is found by name, and stays with its project in the view by state', () => {
  const items = build([row('lancio', { state: 'working' })]);
  expect(filterSidebarItems(items, 'lanc')[0]!.children).toHaveLength(1);
  expect(groupSidebarItemsByState(items, new Map()).rest[0]!.children).toHaveLength(1);
});
