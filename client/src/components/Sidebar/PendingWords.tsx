import { useT } from '../../hooks/useT';
import { STATUS_INK } from '../../lib/statusVisual';
import { usePendingReasonKey } from '../../state/agentActionHooks';

/** A row that waits on its own work says so, in indigo, with what it waits on when known. */
export function PendingWords({ id }: { id?: string }) {
  const tr = useT();
  return <span data-testid="agents-jobs-pending" className={`flex-none text-mini ${STATUS_INK.pending}`}>{tr(usePendingReasonKey(id))}</span>;
}
