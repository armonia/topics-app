import { Fragment } from 'react';
import { POPOVER_DIVIDER, POPOVER_ITEM, POPOVER_ITEM_DANGER } from '@/lib/popoverStyles';
import type { ObjectMenuEntry } from './ObjectMenu';

/** The verbs as menu items: inside the right-click menu, or under a button. */
export function ObjectMenuItems({ entries, testId, onPick }: { entries: readonly ObjectMenuEntry[]; testId: string; onPick: () => void }) {
  return (
    <>
      {entries.map((entry) => {
        const Icon = entry.icon;
        return (
          <Fragment key={entry.id}>
            {entry.separated && <div className={POPOVER_DIVIDER} role="separator" />}
            <button
              type="button"
              role="menuitem"
              data-testid={`${testId}-${entry.id}`}
              disabled={entry.disabled}
              title={entry.title}
              className={`${entry.danger ? POPOVER_ITEM_DANGER : POPOVER_ITEM} disabled:cursor-default disabled:opacity-50`}
              onClick={() => { onPick(); void entry.run(); }}
            >
              <Icon className={`h-3.5 w-3.5 flex-shrink-0 ${entry.danger ? '' : 'text-app-text-secondary'}`} />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            </button>
          </Fragment>
        );
      })}
    </>
  );
}
