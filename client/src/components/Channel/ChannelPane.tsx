/**
 * ONE CHANNEL, TO READ: what people wrote and what the agent answered, live.
 * Nothing here writes: to answer, the person goes to the channel.
 *
 * It counts as read when its end is on screen in a window the person is
 * looking at, so a channel left open behind another tab keeps its number.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bot, ExternalLink, Unplug } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { channelName } from '../../lib/channelColumn';
import { talkBlocks, type TalkBlock } from '../../lib/channelTalk';
import { addCatalogue } from '../../lib/i18n';
import CHANNEL_EN from '../../lib/i18n-channel-en';
import CHANNEL_IT from '../../lib/i18n-channel-it';
import { openLink } from '../../lib/openLink';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { apiFetch } from '../../lib/shell/net';
import { STATUS_INK } from '../../lib/statusVisual';
import { channelById, channelReadAt, markChannelRead, useChannelInFront, useProjectChannels } from '../../state/channelColumn';
import { getProjectLabel } from '../../lib/projectLabel';
import { Button } from '../../ui/primitives/Button';
import { ChannelMark } from '../Agents/ChannelMark';
import { setAgentsPlace } from '../Agents/agentsNav';
import { channelBrand } from '../Agents/channelBrand';
import { PaneCommands } from '../Layout/PaneCommands';
import { SparkLoader } from '../Layout/StreamingIndicator';
import type { ChannelConversation } from '../../../../shared/channel-column';

addCatalogue('it', CHANNEL_IT);
addCatalogue('en', CHANNEL_EN);

const WIDTH = 'mx-auto w-full max-w-3xl px-6 @max-xl:px-4';

export function ChannelPane() {
  const chat = useChannelInFront();
  const channel = channelById(useProjectChannels(), chat);
  const tr = useT();
  if (!chat || !channel) {
    return (
      <div data-testid="channel-pane" className="@container h-full bg-surface">
        <div className={`${WIDTH} pt-10`} data-testid="channel-none">
          <h1 className="m-0 text-body-lg font-semibold text-app-text">{tr('channel.none')}</h1>
          <p className="mb-3 mt-1 text-compact text-app-text-secondary">{tr('channel.noneWhy')}</p>
          <Button className="coarse:min-h-11" onClick={() => { setAgentsPlace({ view: 'channels' }); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'agents' } })); }}>{tr('channel.choose')}</Button>
        </div>
      </div>
    );
  }
  return <Reading key={chat} channel={channel} />;
}

type Channel = NonNullable<ReturnType<typeof channelById>>;

function Reading({ channel }: { channel: Channel }) {
  const tr = useT();
  const { chat, last, state, down } = channel;
  const [talk, setTalk] = useState<ChannelConversation | null>(null);
  const [failed, setFailed] = useState(false);
  // Where the news starts is decided on opening: reading it does not move the line under the eyes.
  const [readAt] = useState(() => channelReadAt(chat));
  const scroller = useRef<HTMLDivElement | null>(null);
  const atEnd = useRef(true);

  const read = useCallback(async () => {
    const res = await apiFetch(`/api/agent-channels/conversation?chat=${encodeURIComponent(chat)}`, { cache: 'no-store' }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) as ChannelConversation | null : null;
    if (Array.isArray(body?.lines)) { setTalk(body); setFailed(false); } else setFailed(true);
  }, [chat]);
  // Read again each time the column says the channel moved.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the fetch resolves
  useEffect(() => { void read(); }, [read, last, state]);

  const blocks = useMemo(() => (talk ? talkBlocks(talk.lines, readAt, talk.answersFrom) : []), [talk, readAt]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !talk) return;
    const news = el.querySelector('[data-news]');
    if (atEnd.current) el.scrollTop = el.scrollHeight;
    // A long run of news opens on its beginning, not past it.
    const top = el.getBoundingClientRect().top + (parseFloat(getComputedStyle(el).scrollPaddingTop) || 0);
    if (atEnd.current && news && news.getBoundingClientRect().top < top) news.scrollIntoView({ block: 'start' });
  }, [talk]);

  const settle = useCallback(() => {
    const el = scroller.current;
    if (!el || !talk) return;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (atEnd.current && el.clientHeight > 0 && document.visibilityState === 'visible' && document.hasFocus()) markChannelRead(channel);
  }, [talk, channel]);
  useEffect(() => {
    settle();
    const el = scroller.current;
    // A tab brought back in front gets its size again: that is when the person sees it.
    const box = el ? new ResizeObserver(settle) : null;
    if (el) box?.observe(el);
    window.addEventListener('focus', settle);
    document.addEventListener('visibilitychange', settle);
    return () => { box?.disconnect(); window.removeEventListener('focus', settle); document.removeEventListener('visibilitychange', settle); };
  }, [settle]);

  const name = channel.name ? channelName(channel.name) : tr('channelRow.unnamed');
  return (
    <div data-testid="channel-pane" data-chat={chat} className="under-chrome @container flex h-full min-h-0 flex-col bg-surface">
      <h1 className="sr-only">{getProjectLabel(channel.projectPath)} › {name}</h1>
      {/* The name is on the tab: beside it, where the channel lives and whether it answers. */}
      <PaneCommands tiers={[420]}>
        {(tier) => (
          <span data-testid="channel-place" className="flex min-w-0 items-center gap-2 px-2 text-compact text-app-text-secondary">
            <ChannelMark channel={channel.service} className="h-4 w-4 flex-none" />
            {/* Never the mark alone: short of room the project is cut, not dropped. */}
            <span className={`min-w-0 truncate ${tier > 0 ? 'max-w-60' : down ? 'max-w-16' : 'max-w-24'}`} title={getProjectLabel(channel.projectPath)}>{getProjectLabel(channel.projectPath)}</span>
            {down && <span className={`flex flex-none items-center gap-1 text-mini ${WARNING_TEXT}`} title={channel.why ?? tr('channelRow.downWhy')}><Unplug size={12} aria-hidden="true" />{tr('channelRow.down')}</span>}
          </span>
        )}
      </PaneCommands>
      <div ref={scroller} onScroll={settle} tabIndex={0} role="log" aria-label={name} className="under-chrome-scroll min-h-0 flex-1 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
        <div className={`${WIDTH} pb-6 pt-4`}>
          {failed && !talk && (
            <p role="alert" className="m-0 flex flex-wrap items-center gap-2 text-compact text-app-text-secondary">{tr('channel.failed')}<Button size="compact" className="coarse:min-h-11" onClick={() => { void read(); }}>{tr('channel.retry')}</Button></p>
          )}
          {talk && blocks.length === 0 && <p className="m-0 text-compact text-app-text-secondary" data-testid="channel-quiet">{tr('channel.quiet')}</p>}
          <ol className="m-0 list-none p-0" data-testid="channel-lines">{blocks.map((block) => <Line key={block.line.id} block={block} />)}</ol>
          {talk && talk.answering !== null && !down && (
            <p className={`m-0 mt-4 flex items-center gap-2 pl-11 text-compact ${STATUS_INK.working}`} data-testid="channel-answering">
              <SparkLoader size={12} activity="think" />{talk.answering ? tr('channel.answering', { who: talk.answering }) : tr('channel.answeringSomeone')}
            </p>
          )}
        </div>
      </div>
      <div className="flex-none border-t border-app-border-subtle py-2">
        <div className={`${WIDTH} flex min-h-7 items-center gap-3`}>
          <p className="m-0 min-w-0 flex-1 text-mini text-app-text-secondary">{tr('channel.readOnly')}</p>
          {talk?.link && <Button icon={ExternalLink} variant="outline" size="compact" testId="channel-open-link" className="coarse:min-h-11" onClick={() => openLink(talk.link!)}>{tr('channel.openIn', { service: channelBrand(channel.service) })}</Button>}
        </div>
      </div>
    </div>
  );
}

const RULE = 'h-px flex-1 bg-current opacity-30';

function Line({ block }: { block: TalkBlock }) {
  const tr = useT();
  const locale = useLocale();
  const { line, day, head, thread, news, answersFrom } = block;
  const at = new Date(line.t);
  const dayWords = () => {
    const today = new Date();
    if (at.toDateString() === today.toDateString()) return tr('channel.today');
    if (at.toDateString() === new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toDateString()) return tr('channel.yesterday');
    return at.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
  };
  const who = line.who || tr('channel.someone');
  return (
    <li data-testid="channel-line" data-by={line.by}>
      {day && <p className="m-0 py-3 text-center text-mini text-app-text-secondary first-letter:uppercase">{dayWords()}</p>}
      {answersFrom && <p className="m-0 py-2 text-center text-mini text-app-text-secondary" data-testid="channel-answers-from">{tr('channel.answersFrom')}</p>}
      {news > 0 && (
        <p data-news="" data-testid="channel-news" className={`m-0 flex items-center gap-3 py-3 text-mini ${STATUS_INK.working}`}>
          <span className={RULE} aria-hidden="true" />{news === 1 ? tr('channel.newOne') : tr('channel.new', { n: news })}<span className={RULE} aria-hidden="true" />
        </p>
      )}
      <div className={`flex gap-x-3 ${head ? 'pt-3' : 'pt-1'}`}>
        {head ? (
          <span aria-hidden="true" className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-mini font-semibold ${line.by === 'agent' ? 'bg-primary/10 text-primary' : 'bg-app-hover text-app-text-secondary'}`}>
            {line.by === 'agent' ? <Bot size={15} /> : who.charAt(0).toLocaleUpperCase()}
          </span>
        ) : <span className="w-8 flex-shrink-0" />}
        <div className="min-w-0 flex-1">
          {head && (
            <p className="m-0 flex flex-wrap items-baseline gap-x-2 text-compact">
              <b className="font-semibold text-app-text">{who}</b>
              <time dateTime={at.toISOString()} className="text-mini tabular-nums text-app-text-secondary">{at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
              {thread && <span className="text-mini text-app-text-secondary" data-testid="channel-line-thread">{tr('channel.in', { thread })}</span>}
            </p>
          )}
          <p className="m-0 whitespace-pre-wrap break-words text-prose text-app-text">{line.text}</p>
        </div>
      </div>
    </li>
  );
}
