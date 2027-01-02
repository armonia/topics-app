/**
 * The steps of a plan in the chat's work panel. A real plan has forty steps of
 * a sentence each: the ones done are one row, the one in progress is whole, the
 * next few follow in two lines at most, and the rest is behind a count. Both
 * counts open where they are.
 */
import '../../lib/chatWorkWords';
import { useState, type ReactNode } from 'react';
import { Check, ChevronRight, Circle } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { RowButton } from '../../ui/primitives/Button';
import { SparkLoader } from '../Layout/StreamingIndicator';

export interface PlanRow { content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }

const NEXT = 5;
const ROW = 'flex items-start gap-1.5 py-0.5';
const FOLD = `${ROW} rounded text-app-text-secondary hover:text-app-text coarse:min-h-11 coarse:items-center`;

function Step({ row, glyph, tone, clamp = false }: { row: PlanRow; glyph: ReactNode; tone: string; clamp?: boolean }) {
  return (
    <p className={`${ROW} ${tone}`}>
      <span className="mt-0.5 shrink-0">{glyph}</span>
      <span className={`min-w-0 break-words ${clamp ? 'line-clamp-2' : ''}`} title={clamp ? row.content : undefined}>
        {row.status === 'in_progress' ? row.activeForm ?? row.content : row.content}
      </span>
    </p>
  );
}

function Fold({ open, testId, onToggle, children }: { open: boolean; testId: string; onToggle: () => void; children: ReactNode }) {
  return (
    <RowButton data-testid={testId} aria-expanded={open} onClick={onToggle} className={FOLD}>
      <ChevronRight size={12} aria-hidden="true" className={`mt-0.5 shrink-0 transition-transform coarse:mt-0 ${open ? 'rotate-90' : ''}`} />
      {children}
    </RowButton>
  );
}

export function PlanSteps({ rows }: { rows: readonly PlanRow[] }) {
  const tr = useT();
  const [doneOpen, setDoneOpen] = useState(false);
  const [restOpen, setRestOpen] = useState(false);
  if (!rows.length) return null;
  const done = rows.filter((r) => r.status === 'completed');
  const now = rows.filter((r) => r.status === 'in_progress');
  const next = rows.filter((r) => r.status === 'pending');
  const rest = next.slice(NEXT);
  const todo = <Circle size={12} aria-hidden="true" />;
  return (
    <div data-testid="chat-work-plan" className="px-2.5 pb-1 text-mini">
      <div className="mb-1.5 h-0.5 overflow-hidden rounded-full bg-app-border">
        <div className="h-full bg-app-text-secondary" style={{ width: `${(done.length / rows.length) * 100}%` }} />
      </div>
      {done.length > 0 && (
        <Fold open={doneOpen} testId="chat-work-done" onToggle={() => setDoneOpen((v) => !v)}>
          {tr(done.length === 1 ? 'chat.work.doneOne' : 'chat.work.done', { n: String(done.length) })}
        </Fold>
      )}
      {doneOpen && done.map((r, i) => <Step key={i} row={r} glyph={<Check size={12} aria-hidden="true" />} tone="pl-4.5 text-app-text-muted" clamp />)}
      {now.map((r, i) => <Step key={i} row={r} glyph={<SparkLoader size={12} />} tone="font-medium text-app-text" />)}
      {next.slice(0, NEXT).map((r, i) => <Step key={i} row={r} glyph={todo} tone="text-app-text-secondary" clamp />)}
      {rest.length > 0 && (
        <Fold open={restOpen} testId="chat-work-rest" onToggle={() => setRestOpen((v) => !v)}>
          {tr(rest.length === 1 ? 'chat.work.moreOne' : 'chat.work.more', { n: String(rest.length) })}
        </Fold>
      )}
      {restOpen && rest.map((r, i) => <Step key={i} row={r} glyph={todo} tone="pl-4.5 text-app-text-secondary" clamp />)}
    </div>
  );
}
