/** The chats where an agent answers, each once, with its project and its last message. */
import type { Agent, Chat } from '../state/agentRegistry';
import type { ChannelPlace } from '../../../shared/channel-origin';
import type { ActivityTurn } from '../components/Agents/useAgentActivity';

export interface ChannelProject { id: string; name: string; channelChats?: string[] }

export interface ChannelRow {
  chat: string;
  /** The chat service («discord»), without the account. */
  service: string;
  /** Null for a private chat, which has no title of its own. */
  name: string | null;
  place: string | null;
  agent: string;
  agentId: string;
  projectId: string | null;
  projectName: string | null;
  threads: { id: string; label: string }[];
  last: ActivityTurn | null;
  /** The rules of this chat, and the ones of its channel it may follow. */
  rules: Chat;
  baseline: Chat | null;
}

export function channelRows({ agents, titles, places, projects, turns }: {
  agents: Agent[]; titles: Record<string, string>; places: Record<string, ChannelPlace>; projects: ChannelProject[]; turns: ActivityTurn[];
}): ChannelRow[] {
  const projectOf = new Map(projects.flatMap((project) => (project.channelChats ?? []).map((chat) => [chat, project.id] as const)));
  const lastOf = new Map<string, ActivityTurn>();
  for (const turn of turns) if (turn.chat && !lastOf.has(turn.chat)) lastOf.set(turn.chat, turn);
  const seen = new Set<string>();
  return agents.flatMap((agent) => agent.chats.flatMap((rules) => {
    if (rules.chat === '*' || seen.has(rules.chat)) return [];
    seen.add(rules.chat);
    return [{
      chat: rules.chat, service: rules.channel.split(':')[0]!, name: titles[rules.chat] ?? null, place: places[rules.chat]?.server ?? null,
      agent: agent.name, agentId: agent.id, projectId: projectOf.get(rules.chat) ?? null,
      threads: Object.keys(places).filter((key) => key.startsWith(`${rules.chat}:`)).map((key) => ({ id: key.slice(rules.chat.length + 1), label: titles[key] ?? places[key]?.thread ?? key.slice(rules.chat.length + 1) })),
      last: lastOf.get(rules.chat) ?? null, rules, baseline: agent.chats.find((c) => c.chat === '*' && c.channel === rules.channel) ?? null,
      projectName: projects.find((project) => project.id === projectOf.get(rules.chat))?.name ?? null,
    }];
  }));
}

/** By project name, the ones with no project last; in a group the newest message first. */
export function groupChannels(rows: ChannelRow[]): Array<{ id: string; name: string | null; rows: ChannelRow[] }> {
  const groups = new Map<string, ChannelRow[]>();
  for (const row of rows) groups.set(row.projectId ?? '', [...(groups.get(row.projectId ?? '') ?? []), row]);
  return [...groups]
    .map(([id, list]) => ({ id, name: list[0]!.projectName, rows: [...list].sort((a, b) => (b.last?.created ?? 0) - (a.last?.created ?? 0)) }))
    .sort((a, b) => Number(!a.id) - Number(!b.id) || (a.name ?? '').localeCompare(b.name ?? ''));
}
