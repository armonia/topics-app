import clsx from 'clsx';

type Palette = { bg: string; side: string; card: string; line: string; text: string; faint: string; accent: string };

/* Fixed colours: a picture of a theme must not follow the theme the page is in. */
const PALETTE: Record<'light' | 'dark', Palette> = {
  light: { bg: '#f5f5f7', side: '#ebebee', card: '#ffffff', line: '#d9d9de', text: '#1d1d1f', faint: '#a1a1a8', accent: '#0a84ff' },
  dark: { bg: '#1c1c1e', side: '#26262a', card: '#2c2c30', line: '#3d3d42', text: '#f2f2f4', faint: '#6e6e76', accent: '#3b9bff' },
};

/** A small picture of the app in one theme: a sidebar, a header and three rows, drawn with CSS. */
function SmallApp({ p, half }: { p: Palette; half?: boolean }) {
  return (
    <div className="flex h-21 w-full" style={{ background: p.bg, width: half ? '200%' : '100%' }} aria-hidden="true">
      <div className="flex w-[28%] flex-col gap-1.5 p-2" style={{ background: p.side }}>
        <span className="h-2 w-3/4 rounded-sm" style={{ background: p.accent }} />
        <span className="h-1.5 w-full rounded-sm" style={{ background: p.line }} />
        <span className="h-1.5 w-2/3 rounded-sm" style={{ background: p.line }} />
      </div>
      <div className="flex flex-1 flex-col gap-1.5 p-2">
        <span className="h-2 w-1/3 rounded-sm" style={{ background: p.text }} />
        {[0, 1, 2].map((i) => (
          <span key={i} className="flex h-3.5 items-center gap-1.5 rounded px-1.5" style={{ background: p.card, border: `1px solid ${p.line}` }}>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: i === 0 ? p.accent : p.faint }} />
            <span className="h-1 flex-1 rounded-sm" style={{ background: p.line }} />
          </span>
        ))}
      </div>
    </div>
  );
}

/** The picture of a theme: light, dark, or the two cut in half for «like the system». */
export function ThemeThumb({ mode }: { mode: 'light' | 'dark' | 'system' }) {
  if (mode === 'system') {
    return (
      <div className="flex h-21 w-full overflow-hidden">
        <div className="w-1/2 overflow-hidden"><SmallApp p={PALETTE.light} half /></div>
        <div className="w-1/2 overflow-hidden"><div className="-translate-x-1/2"><SmallApp p={PALETTE.dark} half /></div></div>
      </div>
    );
  }
  return <SmallApp p={PALETTE[mode]} />;
}

/** The picture of a density: the sidebar rows of the app with the room each setting gives them, in words. */
export function DensityThumb({ rows, density }: { rows: string[]; density: 'compact' | 'comfortable' | 'spacious' }) {
  const height = density === 'compact' ? 'h-5' : density === 'comfortable' ? 'h-7' : 'h-9';
  return (
    <div className="flex flex-col gap-0.5 bg-black/[0.04] p-1.5 dark:bg-white/[0.05]" aria-hidden="true">
      {rows.map((r, i) => (
        <span key={r} className={clsx('flex items-center rounded px-2 text-mini text-app-text', height, i === 0 ? 'bg-black/[0.07] font-medium dark:bg-white/[0.12]' : 'text-app-text-secondary')}>{r}</span>
      ))}
    </div>
  );
}
