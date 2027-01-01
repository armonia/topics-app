/**
 * A ROW OF ICONS in the tab sheet (TABSHEET-02): the frequent gestures at the
 * top, the four sides of a split inside «This tab», zoom and device.
 *
 * ONE STOP FOR THE ARROWS: up and down take the whole row (its first lit icon
 * stands for it), left and right walk inside it.
 */
import '../../lib/i18n-browser-tab-words';
import { useLayoutEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { Spinner } from './Spinner';
import { useT } from '../../hooks/useT';
import type { SheetGesture, SheetStrip } from './tabSheetEntries';

const BUTTONS = 'button:not([disabled])';

export function StripKeys({ children, className, testId }: { children: React.ReactNode; className: string; testId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // Every render: a button lights up or goes out with the page's history.
  useLayoutEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>(BUTTONS).forEach((b, i) => {
      if (i === 0) b.removeAttribute('data-roving-skip');
      else b.setAttribute('data-roving-skip', '');
    });
  });
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLElement>(BUTTONS) ?? []);
    const at = buttons.indexOf(e.target as HTMLElement);
    if (at < 0) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      buttons[(at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      // The menu moves on from the row's own stop, not from the icon inside it.
      buttons[0]?.focus();
    }
  };
  return <div ref={ref} className={className} data-testid={testId} onKeyDown={onKeyDown}>{children}</div>;
}

export function GestureStrip({ strip, onClose }: { strip: SheetStrip; onClose: () => void }) {
  const t = useT();
  const [done, setDone] = useState<string | null>(null);
  const button = (g: SheetGesture) => {
    const Icon = g.icon;
    const flashed = done === g.id;
    const label = flashed ? t('browser.tab.copied') : g.label;
    return (
      <button
        key={g.id}
        type="button"
        role="menuitem"
        data-testid={g.testId}
        title={label}
        aria-label={label}
        aria-pressed={g.pressed}
        disabled={g.disabled}
        onClick={() => {
          if (!g.flashes) onClose();
          g.onSelect?.();
          if (g.flashes) {
            setDone(g.id);
            setTimeout(() => setDone(null), 1200);
          }
        }}
        className={`w-7 h-7 coarse:w-11 coarse:h-11 flex shrink-0 items-center justify-center rounded-md hover:bg-app-hover hover:text-app-text disabled:opacity-30 disabled:hover:bg-transparent transition-colors ${g.pressed ? 'text-primary' : 'text-app-text-secondary'}`}
      >
        {flashed ? <Check size={14} className="text-green-600 dark:text-green-400" />
          : g.busy ? <Spinner size="sm" box={14} tone="current" />
          : <Icon size={14} />}
      </button>
    );
  };
  return (
    <StripKeys className={`flex items-center gap-1 ${strip.label ? 'px-3' : 'px-2'} py-0.5`} testId={`tab-sheet-strip-${strip.id}`}>
      {strip.label && <span className="flex-1 truncate text-compact text-app-text">{strip.label}</span>}
      {strip.start.map(button)}
      {!strip.label && <div className="flex-1" />}
      {strip.end.map(button)}
    </StripKeys>
  );
}
