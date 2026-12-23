import type { ReactNode } from 'react';
import { ArrowUp, Archive, Bot, Folder, Kanban, MessageSquare, SquareTerminal, Workflow } from 'lucide-react';
import clsx from 'clsx';

/**
 * THE APP'S WINDOW, IN SCALE. One drawing for every place a choice about the
 * look is made: the three theme cards, the reading preview and the column.
 *
 * Every measure is in `em`, so the scale is one number, the font size of the
 * frame: 10px draws the window at its true size, `1cqw` fits a window 1000 wide
 * in whatever card holds it. The colours are fixed, not tokens: a picture of the
 * dark theme has to stay dark while the page is light.
 */
export type PreviewTheme = 'light' | 'dark';

export interface PreviewRow {
  kind: 'project' | 'chat' | 'terminal' | 'archived';
  label: string;
  dot?: 'busy' | 'unread';
  /** The open cards of a project, beside its name. */
  count?: number;
  /** The one in front. */
  current?: boolean;
  /** Closed, still listed: no background. */
  closed?: boolean;
}

export interface PreviewWords {
  automations: string;
  agents: string;
  board: string;
  message: string;
  title: string;
  ask: string;
  answers: string[];
  reply: string;
  done: string;
}

interface Palette {
  chrome: string; page: string; project: string; tab: string; current: string; text: string; soft: string; line: string; bubble: string;
}

const PALETTE: Record<PreviewTheme, Palette> = {
  light: { chrome: '#ebecee', page: '#ffffff', project: '#d0d1d4', tab: '#f3f4f5', current: '#ffffff', text: '#1f2023', soft: '#5a5c61', line: '#d9dadd', bubble: '#e4e5e8' },
  dark: { chrome: '#0b0c0e', page: '#1c1d1f', project: '#2d2f33', tab: '#1b1d20', current: '#36383d', text: '#eceef1', soft: '#a3a8b1', line: '#3a3c41', bubble: '#33353a' },
};

const PRIMARY = '#0066ff';
const BUSY = '#f59e0b';

const ROW_ICON = { project: Folder, chat: MessageSquare, terminal: SquareTerminal, archived: Archive } as const;

function Glyph({ icon: Icon, size = 1.4 }: { icon: typeof Folder; size?: number }) {
  return <Icon aria-hidden="true" style={{ width: `${size}em`, height: `${size}em`, flex: 'none' }} />;
}

/** The column: the doors on top, then the projects with what they hold. */
export function PreviewColumn({ theme, rows, words, board = true, width = '24em' }: {
  theme: PreviewTheme;
  rows: PreviewRow[];
  words: PreviewWords;
  board?: boolean;
  width?: string;
}) {
  const p = PALETTE[theme];
  const doors = [{ icon: Workflow, label: words.automations }, { icon: Bot, label: words.agents }, ...(board ? [{ icon: Kanban, label: words.board }] : [])];
  return (
    <div className="flex h-full flex-none flex-col gap-[0.4em] overflow-hidden p-[0.6em]" style={{ width, background: p.chrome, color: p.text }}>
      <div className="flex justify-around py-[0.6em]" style={{ color: p.soft }}>
        {doors.map((d) => (
          <span key={d.label} className="flex flex-col items-center gap-[0.3em]">
            <Glyph icon={d.icon} />
            <span className="text-[1.1em] leading-tight">{d.label}</span>
          </span>
        ))}
      </div>
      {rows.map((r) => {
        const project = r.kind === 'project';
        const background = project ? p.project : r.current ? p.current : r.closed || r.kind === 'archived' ? 'transparent' : p.tab;
        return (
          <div
            key={`${r.kind}-${r.label}`}
            data-preview-row={r.kind}
            className={clsx('flex h-[3.2em] flex-none items-center gap-[0.8em] rounded-[0.7em] px-[0.8em]', !project && 'ml-[0.4em]')}
            style={{ background, color: project || r.current ? p.text : p.soft }}
          >
            <Glyph icon={ROW_ICON[r.kind]} />
            <span className={clsx('min-w-0 flex-1', (project || r.current) && 'font-medium')}>
              <span className="block truncate text-[1.3em] leading-tight">{r.label}</span>
            </span>
            {board && r.count !== undefined && (
              <span className="flex items-center gap-[0.4em]" style={{ color: p.soft }}><Glyph icon={Kanban} size={1.1} /><span className="text-[1.1em]">{r.count}</span></span>
            )}
            {r.dot && <span className="h-[0.7em] w-[0.7em] flex-none rounded-full" style={{ background: r.dot === 'busy' ? BUSY : PRIMARY }} />}
          </div>
        );
      })}
    </div>
  );
}

/** The chat beside it: text size, room between the messages and column width are the ones given. */
function PreviewChat({ theme, words, fontSize, compact, chatWidth, title, topTabs }: {
  theme: PreviewTheme;
  words: PreviewWords;
  fontSize: number;
  compact: boolean;
  /** 0 is the whole pane. */
  chatWidth: number;
  title: boolean;
  topTabs?: string[];
}) {
  const p = PALETTE[theme];
  const text = { fontSize: `${fontSize / 10}em` };
  const gap = compact ? '0.8em' : '1.7em';
  const bubble = (words_: string) => (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-[1em]" style={{ background: p.bubble, padding: compact ? '0.5em 1.1em' : '0.9em 1.4em' }}><span className="block leading-normal" style={text}>{words_}</span></div>
    </div>
  );
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col" style={{ background: p.page, color: p.text }}>
      {topTabs && (
        <div className="flex flex-none gap-[0.5em] p-[0.6em]" style={{ background: p.chrome }}>
          {topTabs.map((t, i) => (
            <span key={t} className="flex h-[2.8em] min-w-0 items-center rounded-[0.7em] px-[1em]" style={{ background: i === 0 ? p.current : p.tab, color: i === 0 ? p.text : p.soft }}>
              <span className="truncate text-[1.2em]">{t}</span>
            </span>
          ))}
        </div>
      )}
      {title && !topTabs && <div className="flex-none px-[2em] pt-[1.4em] font-medium"><span className="text-[1.3em]">{words.title}</span></div>}
      <div className="mx-auto flex min-h-0 w-full flex-1 flex-col px-[2em] py-[2em]" style={{ maxWidth: chatWidth > 0 ? `${chatWidth / 10}em` : undefined, gap }}>
        {bubble(words.ask)}
        {words.answers.map((a) => <p key={a} className="leading-normal"><span style={text}>{a}</span></p>)}
        {bubble(words.reply)}
        <p className="leading-normal"><span style={text}>{words.done}</span></p>
        <div className="mt-auto flex h-[4.4em] flex-none items-center rounded-[1.4em] border px-[1.4em]" style={{ borderColor: p.line, color: p.soft }}>
          <span className="flex-1 text-[1.3em]">{words.message}</span>
          <span className="flex h-[2.6em] w-[2.6em] items-center justify-center rounded-full text-white" style={{ background: PRIMARY }}><Glyph icon={ArrowUp} /></span>
        </div>
      </div>
    </div>
  );
}

export function AppPreview({ theme, rows, words, scale, fontSize = 13, compact = false, chatWidth = 820, tabs = 'side', column = true, title = true }: {
  theme: PreviewTheme;
  rows: PreviewRow[];
  words: PreviewWords;
  /** The size of ten real pixels: `10px` is life size, `1cqw` fits 1000px in the card. */
  scale: string;
  fontSize?: number;
  compact?: boolean;
  chatWidth?: number;
  tabs?: 'side' | 'top';
  /** Off where there is no room for the column, as on a phone. */
  column?: boolean;
  title?: boolean;
}) {
  const top = tabs === 'top';
  return (
    <div aria-hidden="true" className="flex h-full w-full select-none overflow-hidden" style={{ fontSize: scale }}>
      {column && <PreviewColumn theme={theme} rows={top ? rows.filter((r) => r.kind === 'project' || r.closed || r.kind === 'archived') : rows} words={words} />}
      <PreviewChat
        theme={theme} words={words} fontSize={fontSize} compact={compact} chatWidth={chatWidth} title={title}
        topTabs={top ? rows.filter((r) => r.kind === 'chat' && !r.closed).map((r) => r.label).slice(0, 3) : undefined}
      />
    </div>
  );
}

/** The two themes in one picture, cut in half: «like the system». */
export function SplitPreview({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="relative h-full w-full overflow-hidden">
      {left}
      <div className="absolute inset-0" style={{ clipPath: 'inset(0 0 0 50%)' }}>{right}</div>
    </div>
  );
}
