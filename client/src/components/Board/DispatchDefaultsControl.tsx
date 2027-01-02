/**
 * The default engine and fallback order every board inherits unless it has its
 * own (server: the '*' row of `board_settings`). Propless, one store, like
 * `SpendCapControl`, so both settings panels mount the same thing.
 */
import '../../lib/i18n-board-words';
import { useRef, useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { useTaskModelTrigger } from '../../hooks/useTaskModelTrigger';
import { saveDispatchDefaults, useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { TaskModelSelector } from '../Shared/ModelSelector/TaskModelSelector';
import { FALLBACK_ENGINES } from '../../../../shared/fallback-engines';
import type { DispatchDefaults } from '../../lib/board';
import '../../lib/i18n-card-words';

export function DispatchDefaultsControl() {
  const tr = useT();
  const { defaults, saving } = useGlobalDispatchCap();
  const [open, setOpen] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const value = defaults && defaults.dispatchModel !== 'auto' ? defaults.dispatchModel : null;
  const trigger = useTaskModelTrigger(value, false, 'board');

  if (!defaults) return null;

  const order = defaults.dispatchFallbackOrder ?? [];
  const save = (patch: Partial<DispatchDefaults>) => {
    setSaveFailed(false);
    void saveDispatchDefaults(patch).then((ok) => { if (!ok) setSaveFailed(true); });
  };
  // A click appends the engine at the end of the order, a second click takes it out.
  const toggle = (engine: string) => {
    const next = order.includes(engine) ? order.filter((e) => e !== engine) : [...order, engine];
    save({ dispatchFallbackOrder: next.length ? next : null });
  };

  return (
    <div className="space-y-1" data-testid="dispatch-defaults-control">
      <p className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">
        {tr('board.defaults.title')}
      </p>
      <div className="flex items-center justify-between gap-2">
        <span>{tr('board.settings.model')}</span>
        <div className="flex min-w-0 max-w-[62%] justify-end">
          <Button
            buttonRef={buttonRef}
            size="sm"
            icon={Sparkles}
            trailing={<ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />}
            hasPopup="listbox"
            expanded={open}
            testId="default-model-selector"
            onClick={() => setOpen((v) => !v)}
            className="max-w-full coarse:min-h-11"
          >
            <span className="truncate">{trigger.line}</span>
          </Button>
        </div>
        <TaskModelSelector
          open={open}
          anchorRef={buttonRef}
          onClose={() => setOpen(false)}
          align="right"
          testId="default-model-popover"
          ariaLabel={tr('board.defaults.title')}
          variant="full"
          value={value}
          onSelect={(model) => save({ dispatchModel: model ?? 'auto' })}
          automatic={trigger.automatic}
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <span>{tr('board.defaults.fallback')}</span>
        <div className="flex gap-0.5">
          {FALLBACK_ENGINES.map((engine) => {
            const at = order.indexOf(engine);
            return (
              <Button
                key={engine}
                size="sm"
                variant={at >= 0 ? 'confirm' : 'secondary'}
                pressed={at >= 0}
                testId={`default-fallback-${engine}`}
                onClick={saving ? false : () => toggle(engine)}
                className="coarse:min-h-11"
              >{at >= 0 ? `${at + 1}. ${engine}` : engine}</Button>
            );
          })}
        </div>
      </div>
      <p className="text-mini leading-snug text-app-text-secondary">
        {order.length ? tr('board.defaults.hint') : tr('board.defaults.builtIn', { order: FALLBACK_ENGINES.join(', ') })}
      </p>
      {saveFailed && (
        <p role="alert" className="text-mini leading-snug text-red-500">{tr('board.defaults.saveFailed')}</p>
      )}
    </div>
  );
}
