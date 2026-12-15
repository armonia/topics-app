import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { boardApi } from '../../lib/board';
import type { DelegatedSightOkEntry } from '../../../../shared/workflow';

/**
 * The switch that lets an independent reviewer give a UI card's sight-ok (card 1e5ff0d2), and the
 * list of the cards it closed. The server takes the switch only from a person; the list is the
 * trace each delegated close left on its card, newest first, loaded when opened.
 */
export function DelegatedSightOkControl({ projectId, on, onToggle }: {
  projectId: string;
  on: boolean;
  onToggle: (on: boolean) => void;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<DelegatedSightOkEntry[] | null>(null);
  const toggleList = () => {
    const next = !open;
    setOpen(next);
    if (next) boardApi.delegatedSightOks(projectId).then((r) => setEntries(r.entries)).catch(() => setEntries([]));
  };
  return (
    <div className="space-y-1">
      <label className="flex min-h-6 cursor-pointer items-center justify-between gap-2 coarse:min-h-11" title={tr('board.settings.workflow.delegatedSightOkTitle')}>
        <span>{tr('board.settings.workflow.delegatedSightOk')}</span>
        <input type="checkbox" data-testid="board-workflow-delegated-sight-ok" checked={on} onChange={(e) => onToggle(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500" />
      </label>
      <button type="button" data-testid="board-workflow-delegated-list-toggle" onClick={toggleList} className="flex items-center gap-1 text-mini text-app-text-muted hover:text-app-text">
        {open ? <ChevronDown className="h-3 w-3" aria-hidden /> : <ChevronRight className="h-3 w-3" aria-hidden />}
        {tr('board.settings.workflow.delegatedList')}
      </button>
      {open && (
        <ul className="max-h-48 space-y-1 overflow-y-auto" data-testid="board-workflow-delegated-list">
          {entries === null && <li className="text-mini text-app-text-muted">{tr('board.settings.workflow.delegatedLoading')}</li>}
          {entries?.length === 0 && <li className="text-mini text-app-text-muted">{tr('board.settings.workflow.delegatedEmpty')}</li>}
          {entries?.map((e) => (
            <li key={`${e.taskId}-${e.at}`} className="text-mini">
              <span className="font-medium text-app-text">{e.title}</span>
              <span className="text-app-text-muted"> · {new Date(e.at).toLocaleString()}</span>
              <p className="text-app-text-muted">{e.note}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
