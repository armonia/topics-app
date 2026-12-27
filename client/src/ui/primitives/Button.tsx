import type { ComponentPropsWithRef, ReactNode, Ref } from 'react';
import { CircleHelp, type LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import type { Action } from '../types';
import { FOCUS_RING } from '../shell/pressable';

type Variant = 'primary' | 'confirm' | 'secondary' | 'ghost' | 'danger' | 'outline';

/*
 * `confirm` is emerald-700, not the emerald-500/80 of the Board's Approve: that
 * one measures 3.58:1 with white text at 12px, under AA. Same family, legible.
 */
const VARIANT: Record<Variant, string> = {
  primary: 'bg-primary text-on-primary hover:bg-primary-hover',
  confirm: 'bg-emerald-700 text-white hover:bg-emerald-800',
  secondary: 'bg-black/[0.05] text-app-text hover:bg-black/[0.08] dark:bg-white/[0.08] dark:hover:bg-white/[0.12]',
  ghost: 'text-app-text-secondary hover:bg-black/[0.05] hover:text-app-text dark:hover:bg-white/[0.08]',
  danger: 'text-rose-600 hover:bg-rose-500/10 dark:text-rose-400',
  // The bordered command of a card or a list row, as «Account e quote» draws its own.
  outline: 'border border-app-border-light bg-elevated text-app-text hover:bg-app-hover',
};

/*
 * A disabled control turns grey in both themes, whatever its variant: a faded
 * blue still reads as a primary button on a dark surface. No hover, so nothing
 * answers the pointer.
 */
const DISABLED_LOOK = 'cursor-default bg-black/[0.04] text-app-text-tertiary dark:bg-white/[0.05]';
const DISABLED = 'cursor-default opacity-45';

/*
 * Radius and weight travel with the size: `compact` is the 26px control of
 * dense cards and rows (6px corners, regular weight, 12px text), beside the
 * hand-made buttons it has to match.
 */
const SIZE = {
  compact: 'h-6.5 gap-1.25 rounded-sm px-2.25 text-compact',
  sm: 'h-6 gap-1 rounded-lg px-2 text-mini font-medium',
  md: 'h-7 gap-1.5 rounded-lg px-2.5 text-prose font-medium',
  lg: 'h-9 gap-2 rounded-lg px-4 text-prose font-medium',
} as const;

export function Button({ variant = 'secondary', size = 'md', icon: Icon, trailing, onClick, title, label, expanded, pressed, hasPopup, buttonRef, className, testId, children }: {
  variant?: Variant;
  size?: keyof typeof SIZE;
  icon?: LucideIcon;
  /** Something after the label, e.g. the key that triggers it. */
  trailing?: ReactNode;
  /** `false` draws the button disabled: the action is not available here. */
  onClick?: Action;
  title?: string;
  /** Accessible name of a button that shows only a glyph, or whose words do not tell which thing it acts on. */
  label?: string;
  /** For a button that opens and closes a part of the page below it: whether that part is open. */
  expanded?: boolean;
  /** For a toggle: whether it is on. */
  pressed?: boolean;
  /** For a button that opens a picker: the role of what it opens. */
  hasPopup?: 'listbox' | 'menu' | 'dialog';
  /** The DOM button, for a popover that anchors to it. */
  buttonRef?: Ref<HTMLButtonElement>;
  className?: string;
  /** `data-testid` of the button, for the product surfaces the e2e suite reads. */
  testId?: string;
  children: ReactNode;
}) {
  const disabled = onClick === false;
  /*
   * A disabled button that carries a reason stays reachable (`aria-disabled`,
   * not `disabled`): a native disabled control gets no pointer or focus events
   * in some browsers, so its tooltip never opened. On a device that can be
   * touched there is no hover, so the reason is also written under the button.
   */
  const explained = disabled && Boolean(title);
  const button = (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick || undefined}
      disabled={disabled && !explained}
      aria-disabled={explained || undefined}
      aria-label={label}
      aria-expanded={expanded}
      aria-haspopup={hasPopup}
      aria-pressed={pressed}
      data-testid={testId}
      data-tip={title}
      className={clsx(
        'inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
        SIZE[size],
        disabled ? DISABLED_LOOK : VARIANT[variant],
        disabled && variant === 'outline' && 'border border-app-border-light',
        className,
      )}
    >
      {Icon && <Icon size={size === 'sm' || size === 'compact' ? 12 : 14} className="shrink-0" aria-hidden="true" />}
      {children}
      {trailing}
    </button>
  );
  if (!explained) return button;
  return (
    <span className="inline-flex shrink-0 flex-col items-start gap-0.5">
      {button}
      <span className="hidden max-w-64 whitespace-normal text-mini leading-4 text-app-text-tertiary coarse:block">{title}</span>
    </span>
  );
}

/** A round 28px chrome control (search, new, notifications), `raised-control` like the product's. */
export function IconButton({ icon: Icon, label, onClick, pressed, children, className }: {
  icon: LucideIcon;
  label: string;
  /** `false` draws the button disabled: the action is not available here. */
  onClick?: Action;
  /** For a toggle (the sidebar): whether it is on. */
  pressed?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  const disabled = onClick === false;
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      data-tip={label}
      onClick={onClick || undefined}
      disabled={disabled}
      className={clsx('raised-control relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-app-text transition-colors', disabled && DISABLED, className)}
    >
      <Icon size={15} aria-hidden="true" />
      {children}
    </button>
  );
}

/** A command inside a line of text that takes you to another section: underlined like a link, a button because it opens no page. */
export function LinkButton({ onClick, testId, children }: { onClick: () => void; testId?: string; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} className="tap-expand-y underline hover:text-primary">{children}</button>
  );
}

/**
 * The question mark beside a field: it opens the field's explanation on the
 * page, so a finger reaches what a tooltip only shows to a mouse. 44px on touch.
 */
export function HelpButton({ label, title, expanded, controls, onClick, testId }: {
  label: string;
  title: string;
  expanded: boolean;
  /** Id of the text it opens, only while that text is on the page. */
  controls?: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={controls}
      title={title}
      data-testid={testId}
      onClick={onClick}
      className={clsx(
        'tap-expand flex shrink-0 items-center justify-center rounded-sm p-0.5 hover:bg-app-hover coarse:h-11 coarse:w-11',
        expanded ? 'text-app-text' : 'text-app-text-muted',
        FOCUS_RING,
      )}
    ><CircleHelp className="h-3.5 w-3.5" aria-hidden="true" /></button>
  );
}

/**
 * The question mark beside a field: it opens the field's explanation on the
 * page, so a finger reaches what a tooltip only shows to a mouse. 44px on touch.
 */
export function HelpButton({ label, title, expanded, controls, onClick, testId }: {
  label: string;
  title: string;
  expanded: boolean;
  /** Id of the text it opens, only while that text is on the page. */
  controls?: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={controls}
      title={title}
      data-testid={testId}
      onClick={onClick}
      className={clsx(
        'tap-expand flex shrink-0 items-center justify-center rounded-sm p-0.5 hover:bg-app-hover coarse:h-11 coarse:w-11',
        expanded ? 'text-app-text' : 'text-app-text-muted',
        FOCUS_RING,
      )}
    ><CircleHelp className="h-3.5 w-3.5" aria-hidden="true" /></button>
  );
}

/**
 * A whole row that is one button: it opens a place, or its own details under it
 * (`aria-expanded`). The layout is the caller's; the hover, the focus ring and
 * the finger's height are the same on every list.
 */
export function RowButton({ className, ...rest }: ComponentPropsWithRef<'button'>) {
  return (
    <button
      type="button"
      {...rest}
      className={clsx('w-full text-left transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 coarse:min-h-11', className)}
    />
  );
}

const TEXT_TONE = {
  link: 'text-primary hover:underline',
  quiet: 'text-mini text-app-text-secondary hover:text-app-text',
} as const;

/**
 * A command written as words in a line of text: the name that opens a place
 * (`link`), «Show all» after a text (`quiet`). No box, so it keeps the line's height.
 */
export function TextButton({ tone, className, ...rest }: ComponentPropsWithRef<'button'> & { tone: keyof typeof TEXT_TONE }) {
  return <button type="button" {...rest} className={clsx('rounded-xs font-medium', TEXT_TONE[tone], className)} />;
}
