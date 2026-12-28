/** What a call that has not started is doing, on its row: being written, or waiting its turn. */
import { Clock, PenLine } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { ToolCallDetail } from '../../types';
import '../../lib/i18n-live-words';

function writingKey(detail: ToolCallDetail): string {
  if (detail.type === 'shell') return 'tool.writingInput';
  return detail.type === 'write' || detail.type === 'edit' ? 'tool.writingFile' : 'tool.writingCall';
}

export function RowPhaseChip({ isWriting, detail }: { isWriting: boolean; detail: ToolCallDetail }) {
  const tr = useT();
  const Icon = isWriting ? PenLine : Clock;
  return (
    <span
      data-testid="tool-queued"
      data-phase={isWriting ? 'writing' : 'queued'}
      className="inline-flex items-center gap-1 text-mini text-app-text-muted"
    >
      <Icon size={11} aria-hidden="true" />
      {tr(isWriting ? writingKey(detail) : 'tool.queued')}
    </span>
  );
}
