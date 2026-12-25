/** How a channel's messages are laid out to be read: days, who speaks, where the news starts. Pure. */
import type { ChannelLine } from '../../../shared/channel-column';

export interface TalkBlock {
  line: ChannelLine;
  /** First of its day. */
  day: boolean;
  /** Says who and when: not the same person going on. */
  head: boolean;
  /** The thread that starts here, when it is not the one above. */
  thread: string | null;
  /** On the first new message: how many are new. 0 elsewhere. */
  news: number;
  /** The first line since the agents' answers are kept, when older ones are above it. */
  answersFrom: boolean;
}

/** The same person going on after this long is named again. */
const PAUSE_MS = 10 * 60_000;

export function talkBlocks(lines: readonly ChannelLine[], readAt: number | null, answersFrom: number | null): TalkBlock[] {
  const isNews = (line: ChannelLine) => readAt !== null && line.t > readAt && line.by === 'person';
  const news = lines.filter(isNews).length;
  const firstNews = news > 0 ? lines.findIndex(isNews) : -1;
  return lines.map((line, i) => {
    const above = lines[i - 1];
    const day = !above || new Date(above.t).toDateString() !== new Date(line.t).toDateString();
    const kept = answersFrom !== null && !!above && above.t < answersFrom && line.t >= answersFrom;
    const thread = line.thread !== (above?.thread ?? null) ? line.thread : null;
    return {
      line, day, thread, news: i === firstNews ? news : 0, answersFrom: kept,
      head: day || kept || i === firstNews || above.who !== line.who || above.by !== line.by || above.thread !== line.thread || line.t - above.t > PAUSE_MS,
    };
  });
}
