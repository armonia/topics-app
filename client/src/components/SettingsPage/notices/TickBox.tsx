/** One place of a grid of choices, ticked or not. The box is small, its target is a finger's. */
import clsx from 'clsx';
import { Check } from 'lucide-react';
import { PressArea } from '../../../ui/primitives/Bare';

export function TickBox({ checked, onChange, label, disabled, testId }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <PressArea
      role="checkbox" aria-checked={checked} aria-label={label} disabled={disabled} data-testid={testId} onClick={() => onChange(!checked)}
      className="group relative mx-auto flex h-11 w-11 items-center justify-center rounded-lg disabled:opacity-50"
    >
      <span className={clsx(
        'flex h-5 w-5 items-center justify-center rounded-sm border transition-colors',
        checked ? 'border-primary bg-primary text-on-primary' : 'border-black/25 bg-surface group-hover:border-primary dark:border-white/25',
      )}
      >
        {checked && <Check size={13} strokeWidth={3} aria-hidden="true" />}
      </span>
    </PressArea>
  );
}
