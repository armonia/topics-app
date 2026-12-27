/** The steps of a plan in the chat's work panel: how far it is, the ones done as a count, then what comes. */
import { Check, Circle } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { SparkLoader } from '../Layout/StreamingIndicator';

export interface PlanRow { content: string; status: 'pending' | 'in_progress' | 'completed' }

export function PlanSteps({ rows, max }: { rows: readonly PlanRow[]; max: number }) {
  const tr = useT();
  if (!rows.length) return null;
  const done = rows.filter((r) => r.status === 'completed').length;
  const left = rows.filter((r) => r.status !== 'completed');
  const more = left.length - max;
  return (
    <div data-testid="chat-work-plan" className="px-2.5 pb-1 text-mini">
      <div className="mb-1.5 h-0.5 overflow-hidden rounded-full bg-app-border"><div className="h-full bg-app-text-secondary" style={{ width: `${(done / rows.length) * 100}%` }} /></div>
      {done > 0 && <p className="flex items-center gap-1.5 py-0.5 text-app-text-secondary"><Check size={12} aria-hidden="true" />{tr(done === 1 ? 'chat.work.doneOne' : 'chat.work.done', { n: String(done) })}</p>}
      {left.slice(0, max).map((r, i) => (
        <p key={i} className={`flex items-start gap-1.5 py-0.5 ${r.status === 'in_progress' ? 'font-medium text-app-text' : 'text-app-text-secondary'}`}>
          <span className="mt-0.5 shrink-0">{r.status === 'in_progress' ? <SparkLoader size={12} /> : <Circle size={12} aria-hidden="true" />}</span>{r.content}
        </p>
      ))}
      {more > 0 && <p className="py-0.5 pl-4.5 text-app-text-muted">{tr(more === 1 ? 'chat.work.moreOne' : 'chat.work.more', { n: String(more) })}</p>}
    </div>
  );
}
