/**
 * The channels under a project, as the column draws them: what is new since the
 * person last read each one. Pure; the live state is `state/channelColumn.ts`.
 */
import type { ChannelColumnRow } from '../../../shared/channel-column';
import { splitStatusSign } from './channelSign';

/** When each channel was last read (ms), by chat id. The same on every device of the person. */
export type ChannelReads = Readonly<Record<string, number>>;

export interface SidebarChannel extends ChannelColumnRow {
  /** Messages of other people after the last reading. */
  unread: number;
  /** When the first of them arrived; 0 when there is none. */
  since: number;
}

export const channelName = (name: string): string => splitStatusSign(name).name;

/** What the server keeps under the key: anything that is not a time is dropped. */
export function readsOf(value: unknown): ChannelReads {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).filter(([, t]) => typeof t === 'number' && t > 0)) as ChannelReads;
}

export function laterReads(a: ChannelReads, b: ChannelReads): ChannelReads {
  const out: Record<string, number> = { ...a };
  for (const [chat, t] of Object.entries(b)) out[chat] = Math.max(out[chat] ?? 0, t);
  return out;
}

/** The channels never seen before start as read: their past is not news. */
export function newReads(rows: readonly ChannelColumnRow[], reads: ChannelReads): ChannelReads {
  return Object.fromEntries(rows.filter((row) => !(row.chat in reads) && row.last > 0).map((row) => [row.chat, row.last]));
}

/** A service that does not answer has no name, mark or time to give: the ones already known stay. */
export function keepKnown(rows: readonly ChannelColumnRow[], known: readonly ChannelColumnRow[]): ChannelColumnRow[] {
  const byChat = new Map(known.map((row) => [row.chat, row]));
  return rows.map((row) => {
    const old = byChat.get(row.chat);
    return old ? { ...row, service: row.service || old.service, name: row.name ?? old.name, last: row.last || old.last } : row;
  });
}

export function channelsByProject(rows: readonly ChannelColumnRow[], reads: ChannelReads): ReadonlyMap<string, SidebarChannel[]> {
  const out = new Map<string, SidebarChannel[]>();
  for (const row of rows) {
    const read = reads[row.chat];
    const fresh = read === undefined ? [] : row.arrivals.filter((t) => t > read);
    const channel = { ...row, unread: fresh.length, since: fresh[0] ?? 0 };
    const list = out.get(row.projectPath);
    if (list) list.push(channel); else out.set(row.projectPath, [channel]);
  }
  return out;
}

/** The channels that count on their project's row and tab: one each, whatever is unread in them. */
export const channelsWithNews = <C extends SidebarChannel>(channels: readonly C[]): C[] => channels.filter((channel) => channel.unread > 0);

/** How many channels a project shows before the rest folds. */
export const CHANNELS_SHOWN = 3;

/**
 * The channels in sight and the ones under «N more channels». One with something
 * new, or the one being read (`keep`), is always in sight. Never one alone
 * folded: its row would take the place of the one that hides it.
 */
export function foldChannels<T>(channels: readonly T[], keep: (channel: T) => boolean): { shown: readonly T[]; folded: readonly T[] } {
  const folded = channels.filter((channel, i) => i >= CHANNELS_SHOWN && !keep(channel));
  if (folded.length < 2) return { shown: channels, folded: [] };
  return { shown: channels.filter((channel) => !folded.includes(channel)), folded };
}
