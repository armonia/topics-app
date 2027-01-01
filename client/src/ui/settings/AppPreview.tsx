import type { ReactNode } from 'react';
import { Activity, ArrowUp, Archive, Bot, Cpu, Folder, Kanban, MemoryStick, MessageSquare, SquareTerminal } from 'lucide-react';
import clsx from 'clsx';
import { inPicture, PREVIEW_BUSY, PREVIEW_PALETTE, PREVIEW_PRIMARY, PREVIEW_SCALE, type PreviewTheme } from './previewLook';

/**
 * THE APP'S WINDOW, IN SCALE. One drawing for every place a choice about the
 * look is made: the three theme cards, the reading preview and the column.
 *
 * Every measure is in `em`, so the scale is one number, the font size of the
 * frame: 10px draws the window at its true size, `1cqw` fits a window 1000 wide
 * in whatever card holds it. The colours are fixed, not tokens: a picture of the
 * dark theme has to stay dark while the page is light.
 */
export type { PreviewTheme };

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
  agents: string;
  board: string;
  message: string;
  title: string;
  ask: string;
  answers: string[];
  reply: string;
  done: string;
}

const ROW_ICON = { project: Folder, chat: MessageSquare, terminal: SquareTerminal, archived: Archive } as const;

function Glyph({ icon: Icon, size = 1.4 }: { icon: typeof Folder; size?: number }) {
  return <Icon aria-hidden="true" style={{ width: `${size}em`, height: `${size}em`, flex: 'none' }} />;
}

/** The card at the foot of the column: your name and the figures that are on. */
export interface PreviewFoot { name: string; memory: boolean; cpu: boolean; fps: boolean }

/** The column: the doors on top, then the projects with what they hold. */
export function PreviewColumn({ theme, rows, words, board = true, width = '24em', foot }: {
  foot?: PreviewFoot;
  theme: PreviewTheme;
  rows: PreviewRow[];
  words: PreviewWords;
  board?: boolean;
  width?: string;
}) {
  const p = PREVIEW_PALETTE[theme];
  const doors = [{ icon: Bot, label: words.agents }, ...(board ? [{ icon: Kanban, label: words.board }] : [])];
  return (
    <div aria-hidden="true" data-testid="app-picture" className="flex h-full flex-none flex-col gap-4 overflow-hidden p-6" style={{ ...PREVIEW_SCALE, width, background: p.chrome, color: p.text }}>
      <div className="flex justify-around py-6" style={{ color: p.soft }}>
        {doors.map((d) => (
          <span key={d.label} className="flex flex-col items-center gap-3">
            <Glyph icon={d.icon} />
            <span className="text-[length:--spacing(11)] leading-tight">{d.label}</span>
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
            className={clsx('flex h-32 flex-none items-center gap-8 rounded-[--spacing(7)] px-8', !project && 'ml-4')}
            style={{ background, color: project || r.current ? p.text : p.soft }}
          >
            <Glyph icon={ROW_ICON[r.kind]} />
            <span className={clsx('min-w-0 flex-1', (project || r.current) && 'font-medium')}>
              <span className="block truncate text-[length:--spacing(13)] leading-tight">{r.label}</span>
            </span>
            {board && r.count !== undefined && (
              <span className="flex items-center gap-4" style={{ color: p.soft }}><Glyph icon={Kanban} size={1.1} /><span className="text-[length:--spacing(11)]">{r.count}</span></span>
            )}
            {r.dot && <span className="h-7 w-7 flex-none rounded-full" style={{ background: r.dot === 'busy' ? PREVIEW_BUSY : PREVIEW_PRIMARY }} />}
          </div>
        );
      })}
      {foot && (
        <div data-preview-foot="" className="mt-auto flex h-28 flex-none items-center gap-6 px-4" style={{ color: p.soft }}>
          <span className="flex h-20 w-20 flex-none items-center justify-center rounded-full font-semibold text-white" style={{ background: PREVIEW_PRIMARY }}><span className="text-[length:--spacing(10)]">{foot.name.slice(0, 1)}</span></span>
          <span className="min-w-0 flex-1 truncate text-[length:--spacing(12)]" style={{ color: p.text }}>{foot.name}</span>
          {foot.memory && <PreviewFigure icon={MemoryStick} text="402 MB" />}
          {foot.cpu && <PreviewFigure icon={Cpu} text="5%" />}
          {foot.fps && <PreviewFigure icon={Activity} text="60 fps" />}
        </div>
      )}
    </div>
  );
}

function PreviewFigure({ icon, text }: { icon: typeof Folder; text: string }) {
  return <span className="flex flex-none items-center gap-2"><Glyph icon={icon} size={1.1} /><span className="text-[length:--spacing(11)]">{text}</span></span>;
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
  const p = PREVIEW_PALETTE[theme];
  const text = { fontSize: inPicture(fontSize) };
  const gap = compact ? '0.8em' : '1.7em';
  const bubble = (words_: string) => (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-[--spacing(10)]" style={{ background: p.bubble, padding: compact ? '0.5em 1.1em' : '0.9em 1.4em' }}><span className="block leading-normal" style={text}>{words_}</span></div>
    </div>
  );
  return (
    <div data-testid="app-picture" className="flex h-full min-w-0 flex-1 flex-col" style={{ ...PREVIEW_SCALE, background: p.page, color: p.text }}>
      {topTabs && (
        <div className="flex flex-none gap-5 p-6" style={{ background: p.chrome }}>
          {topTabs.map((t, i) => (
            <span key={t} className="flex h-28 min-w-0 items-center rounded-[--spacing(7)] px-10" style={{ background: i === 0 ? p.current : p.tab, color: i === 0 ? p.text : p.soft }}>
              <span className="truncate text-[length:--spacing(12)]">{t}</span>
            </span>
          ))}
        </div>
      )}
      {title && !topTabs && <div className="flex-none px-20 pt-14 font-medium"><span className="text-[length:--spacing(13)]">{words.title}</span></div>}
      <div className="mx-auto flex min-h-0 w-full flex-1 flex-col px-20 py-20" style={{ maxWidth: chatWidth > 0 ? inPicture(chatWidth) : undefined, gap }}>
        {bubble(words.ask)}
        {words.answers.map((a) => <p key={a} className="leading-normal"><span style={text}>{a}</span></p>)}
        {bubble(words.reply)}
        <p className="leading-normal"><span style={text}>{words.done}</span></p>
        <div className="mt-auto flex h-44 flex-none items-center rounded-[--spacing(14)] border px-14" style={{ borderColor: p.line, color: p.soft }}>
          <span className="flex-1 text-[length:--spacing(13)]">{words.message}</span>
          <span className="flex h-26 w-26 items-center justify-center rounded-full text-white" style={{ background: PREVIEW_PRIMARY }}><Glyph icon={ArrowUp} /></span>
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
