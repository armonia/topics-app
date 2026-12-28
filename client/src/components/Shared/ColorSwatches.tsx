/**
 * A row of colour dots to pick one, or none. Which colours is the caller's
 * choice, so the palette of one thing does not become everybody's.
 */
export function ColorSwatches({ colors, value, onChange, label, noneLabel }: {
  colors: readonly string[];
  value: string | null;
  onChange: (color: string | null) => void;
  /** Accessible name of the group. */
  label: string;
  /** Accessible name of the empty dot. */
  noneLabel: string;
}) {
  return (
    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={label}>
      {[null, ...colors].map((c) => (
        <button
          key={c ?? 'none'}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={c ?? noneLabel}
          onClick={() => onChange(c)}
          className={`h-6 w-6 coarse:h-9 coarse:w-9 rounded-full border ${value === c ? 'ring-2 ring-primary ring-offset-1' : 'border-app-border'}`}
          style={c ? { backgroundColor: c } : undefined}
        />
      ))}
    </div>
  );
}
