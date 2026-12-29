import type { ComponentPropsWithRef, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import type { FieldRef, Tone } from '../types';
import { TONE_CHIP, TONE_TEXT } from '../tone';
import { FIELD_ICON, FIELD_TONE } from '../icons';

/**
 * The chip of the Board cards: 20px tall, 11px text, a 15% fill of its tone.
 * `strong` raises the weight for a chip that names an actor.
 */
export function Chip({ tone = 'neutral', icon: Icon, strong, title, className, children }: {
  tone?: Tone;
  icon?: LucideIcon;
  strong?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      data-tip={title}
      className={clsx(
        'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-mini leading-4',
        strong && 'font-medium',
        TONE_CHIP[tone],
        className,
      )}
    >
      {Icon && <Icon size={12} className="shrink-0" aria-hidden="true" />}
      {children}
    </span>
  );
}

/**
 * A chip that is pressed: a filter of a toolbar, a card named inside another.
 * Shape and colour are the caller's; the button type is not, and the focus ring is the app's one (`index.css`).
 */
export function ChipButton({ className, ...rest }: ComponentPropsWithRef<'button'>) {
  return <button type="button" {...rest} className={className} />;
}

/**
 * A named piece of data (`PEC.mittente`, `Scadenza ×2`): a neutral chip whose
 * glyph carries the kind in its own tint, so a column of chips is scanned by
 * kind first and read second.
 * @knipignore used by the ui kit and its gallery, outside the production graph
 */
export function FieldChip({ field, className }: { field: FieldRef; className?: string }) {
  const Icon = FIELD_ICON[field.kind];
  return (
    <span className={clsx('inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-black/[0.05] px-1.5 text-mini leading-4 text-app-text dark:bg-white/10', className)}>
      <Icon size={12} className={clsx('shrink-0', TONE_TEXT[FIELD_TONE[field.kind]])} aria-hidden="true" />
      {/* Its own box so a long name ends in an ellipsis when the chip is given a max width; a short one draws as before. */}
      <span className="min-w-0 truncate">{field.name}</span>
    </span>
  );
}

/**
 * A count in a small round badge, the one the sidebar rows carry.
 * @knipignore used by the ui kit and its gallery, outside the production graph
 */
export function Count({ value, onFill, tone = 'neutral', className }: {
  value: number | string;
  onFill?: boolean;
  tone?: 'neutral' | 'blue' | 'red';
  className?: string;
}) {
  return (
    <span
      className={clsx(
        'inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-mini font-semibold leading-none tabular-nums',
        onFill ? 'bg-black/25 text-white' : tone === 'blue' ? 'bg-[#0a84ff] text-white' : tone === 'red' ? 'bg-rose-500 text-white' : 'bg-black/[0.07] text-app-text-secondary dark:bg-white/[0.12]',
        className,
      )}
    >
      {value}
    </span>
  );
}

const KEY_TONE = {
  plain: 'border-app-border-light bg-surface text-[var(--kbd-text)]',
  /** The key of the highlighted choice. */
  on: 'border-primary bg-primary text-on-primary',
  /** On a coloured button. */
  fill: 'border-white/25 bg-black/20 text-white',
} as const;
const KEY = 'h-4 min-w-4 shrink-0 items-center justify-center rounded-xs border px-1 font-sans text-mini font-medium leading-none';

/**
 * A keyboard key, as the hints of the product print it.
 * @knipignore used by the ui kit and its gallery, outside the production graph
 */
export function KeyHint({ children }: { children: ReactNode }) {
  return <kbd className={clsx('inline-flex', KEY, KEY_TONE.plain)}>{children}</kbd>;
}

/**
 * The key that presses the button it sits in. Drawn, not written: it stays out
 * of the button's name and of its text. It takes its room from the start
 * (`shown` only paints it), so the button never changes width. Without a
 * keyboard it is not there: the nearest thing a page can ask is a mouse as the
 * main pointer, which a phone and a tablet do not have.
 */
export function ButtonKey({ keys, tone = 'plain', shown = true }: { keys: string; tone?: keyof typeof KEY_TONE; shown?: boolean }) {
  return (
    <kbd
      aria-hidden="true"
      data-key={keys}
      className={clsx(
        'hidden before:content-[attr(data-key)] [@media(hover:hover)_and_(pointer:fine)]:inline-flex',
        KEY, KEY_TONE[tone], !shown && 'invisible',
      )}
    />
  );
}
