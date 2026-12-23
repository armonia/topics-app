/**
 * The default engine and fallback order every board inherits unless it has its
 * own (server: the '*' row of `board_settings`). Propless, one store, like
 * `SpendCapControl`, so both settings panels mount the same thing.
 */
import { useRef, useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useTaskModelTrigger } from '../../hooks/useTaskModelTrigger';
import { saveDispatchDefaults, useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { TaskModelSelector } from '../Shared/ModelSelector/TaskModelSelector';
import { FALLBACK_ENGINES } from '../../../../shared/fallback-engines';
import type { DispatchDefaults } from '../../lib/board';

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
        <button
          ref={buttonRef}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          data-testid="default-model-selector"
          onClick={() => setOpen((v) => !v)}
          className="flex h-8 min-w-0 max-w-[62%] items-center gap-1 rounded-md bg-black/5 dark:bg-white/5 px-2 text-mini text-app-text-secondary coarse:min-h-11 hover:bg-black/5 dark:hover:bg-white/10"
        >
          <Sparkles className="h-3 w-3 shrink-0" />
          <span className="truncate">{trigger.line}</span>
          <ChevronDown className="h-3 w-3 shrink-0" />
        </button>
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
              <button
                key={engine}
                type="button"
                aria-pressed={at >= 0}
                disabled={saving}
                data-testid={`default-fallback-${engine}`}
                onClick={() => toggle(engine)}
                className={`rounded px-1.5 py-0.5 coarse:min-h-11 ${at >= 0 ? 'bg-emerald-500/80 text-white' : 'bg-black/5 dark:bg-white/5 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10'}`}
              >{at >= 0 ? `${at + 1}. ${engine}` : engine}</button>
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
