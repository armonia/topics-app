import type { KeyboardEvent, ReactNode } from 'react';
import { Check } from 'lucide-react';
import clsx from 'clsx';

/** The dot of a radio drawn as a card. */
export function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={clsx('inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border', checked ? 'border-primary bg-primary text-white' : 'border-black/25 dark:border-white/30')}
    >
      {checked && <Check size={10} strokeWidth={3} />}
    </span>
  );
}

/**
 * One choice among a few, drawn as a picture of the result with its name under
 * it: a radio, so only one is on, and only that one is a tab stop.
 */
export function ChoiceCard({ label, hint, checked, onSelect, children, disabled, title, testId }: {
  label: string;
  hint?: string;
  checked: boolean;
  onSelect: () => void;
  children: ReactNode;
  disabled?: boolean;
  title?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={checked ? 0 : -1}
      disabled={disabled}
      data-tip={title}
      data-testid={testId}
      onClick={onSelect}
      className={clsx('group min-w-0 rounded-lg text-left', disabled && 'cursor-default opacity-50')}
    >
      <div
        className={clsx(
          '@container aspect-[16/10] overflow-hidden rounded-lg ring-offset-2 ring-offset-surface transition-shadow group-focus-visible:focus-mark',
          checked ? 'ring-2 ring-primary' : 'ring-1 ring-app-border group-hover:ring-app-border-light',
        )}
      >
        {children}
      </div>
      <div className="flex items-center gap-2 px-0.5 pb-1 pt-2.5">
        <RadioMark checked={checked} />
        <div className="min-w-0 flex-1">
          <div className="text-prose font-medium leading-4.5 text-app-text">{label}</div>
          {hint && <div className="hidden text-compact leading-4 text-app-text-secondary @2xl:block">{hint}</div>}
        </div>
      </div>
    </button>
  );
}

/** Arrows move the choice and the focus together, as in any radio group; without `choose`, the focus alone. */
export function walkRadios(e: KeyboardEvent<HTMLDivElement>, choose = true) {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')];
  const at = radios.findIndex((r) => r === e.target);
  if (at < 0) return;
  e.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  if (choose) next.click();
}

/** The set of choice cards: a radio group with its name. */
export function ChoiceGroup({ ariaLabel, columns = 3, children }: { ariaLabel: string; columns?: 2 | 3; children: ReactNode }) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} onKeyDown={(e) => walkRadios(e)} className={clsx('grid min-w-0 gap-2.5 @2xl:gap-4', columns === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
      {children}
    </div>
  );
}
