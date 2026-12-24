import { useRef } from 'react';
import { segmentTarget } from './controlKeys';

/** A lucide icon, or anything with the same two props. */
type Glyph = React.ComponentType<{ size?: number; className?: string }>;

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /** With an icon the label becomes the accessible name and the tooltip. */
  icon?: Glyph;
  /** How many things the choice holds, after its label. */
  count?: number;
  /** Ink of the count when it asks for attention; muted otherwise. */
  countClassName?: string;
}

/**
 * Segmented: two or three choices in one row, the current one marked by an
 * indicator that slides under it.
 *
 * A `radiogroup` of `radio`s, with the checked radio as the only tab stop, the
 * way a native radio group behaves. The indicator moves on `control-slide`
 * (index.css), the shared token of a control that answers a click, so the
 * global reduced-motion rule stops it with everything else.
 */
export interface SegmentedProps<T extends string> {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  ariaLabel: string;
  /** `data-testid` on the group; each radio gets `${testId}-${value}`. */
  testId?: string;
  disabled?: boolean;
  className?: string;
  /** The value is not known (still being read, or the read failed): no choice is marked, none is claimed. */
  unset?: boolean;
  /** Choices per row, for a list too long for one: the rest goes on the next. Default: all on one row. */
  columns?: number;
}

/**
 * The control itself. An icon-only choice keeps its label on `data-tip`, the
 * attribute the preview layer (`client/src/ui/`) draws its tooltip from, so the
 * browser never shows one of its own. The preview imports this one: its bundle
 * then carries no `title` at all, which is what `check-ui-native` reads.
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  disabled = false,
  className = '',
  unset = false,
  columns,
  optionAttributes = tipOnData,
}: SegmentedProps<T> & {
  /** What an option's radio carries beyond its role: where its tooltip text lives. */
  optionAttributes?: (o: SegmentedOption<T>) => Record<string, string> | undefined;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  const count = options.length;
  const perRow = Math.min(columns ?? count, count);
  const rows = Math.ceil(count / perRow);

  const onKeyDown = (e: React.KeyboardEvent) => {
    // From the option in focus, not from the checked one: a caller that shows
    // the value only once saved would send a second press back to the first step.
    const at = refs.current.indexOf(e.target as HTMLButtonElement);
    const next = segmentTarget(e.key, at < 0 ? index : at, count, perRow);
    if (next === null) return;
    // Stopped here: inside a menu level ArrowLeft would otherwise close the
    // level, and the host's roving would move the focus away.
    e.preventDefault();
    e.stopPropagation();
    // Up and down only move the focus: they are how a menu is walked, and
    // walking past a control must not change it. Enter or Space chooses.
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') onChange(options[next].value);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      data-testid={testId}
      onKeyDown={onKeyDown}
      className={`relative grid flex-shrink-0 rounded-md bg-black/5 p-0.5 dark:bg-white/10 ${disabled ? 'opacity-40' : ''} ${className}`}
      style={{ gridTemplateColumns: `repeat(${perRow}, minmax(0, 1fr))` }}
    >
      {!unset && <span
        aria-hidden="true"
        className="control-slide pointer-events-none absolute left-0.5 top-0.5 rounded bg-app-bg shadow-sm ring-1 ring-black/5 dark:bg-white/15 dark:ring-white/10"
        style={{
          width: `calc((100% - 0.25rem) / ${perRow})`,
          height: `calc((100% - 0.25rem) / ${rows})`,
          transform: `translate(${(index % perRow) * 100}%, ${Math.floor(index / perRow) * 100}%)`,
        }}
      />}
      {options.map((o, i) => {
        const checked = !unset && i === index;
        const Icon = o.icon;
        // `min-h-6`: a segment is at least 24 tall with the mouse (WCAG
        // 2.5.8). Text segments were 21, icon segments 17 (usability audit,
        // 04/10); under a finger `coarse:min-h-11` already took them to 44.
        return (
          <button
            key={o.value}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={Icon ? o.label : undefined}
            {...optionAttributes(o)}
            tabIndex={checked || (unset && i === 0) ? 0 : -1}
            disabled={disabled}
            data-testid={testId ? `${testId}-${o.value}` : undefined}
            onClick={() => { if (!checked) onChange(o.value); }}
            className={`relative z-10 flex min-h-6 min-w-0 items-center justify-center gap-1 rounded ${rows > 1 ? 'px-0.5' : 'px-2'} py-0.5 text-mini coarse:min-h-11 coarse:min-w-11 coarse:text-compact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 ${
              checked ? 'text-app-text' : 'text-app-text-secondary hover:text-app-text'
            }`}
          >
            {Icon ? <Icon size={13} className="flex-shrink-0" /> : <span className="truncate">{o.label}</span>}
            {o.count !== undefined && (
              <span data-testid={testId ? `${testId}-${o.value}-count` : undefined} className={`flex-shrink-0 tabular-nums ${o.countClassName ?? 'text-app-text-muted'}`}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function tipOnData(o: SegmentedOption<string>): Record<string, string> | undefined {
  return o.icon ? { 'data-tip': o.label } : undefined;
}

function tipOnTitle(o: SegmentedOption<string>): Record<string, string> | undefined {
  return o.icon ? { title: o.label } : undefined;
}

/**
 * The product's Segmented: an icon-only choice keeps its label on `title`,
 * which the product's TooltipDelegate turns into its own tooltip (and back,
 * so the accessible description stays).
 */
export function Segmented<T extends string>(props: SegmentedProps<T>) {
  return <SegmentedControl {...props} optionAttributes={tipOnTitle} />;
}
