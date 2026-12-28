/**
 * A file while the model writes it (CHAT-TOOL-19): its name as soon as it is
 * known, how many lines have arrived, and the last of them.
 *
 * A call cut halfway keeps this shape: what it holds is a piece of the file, and
 * drawing it as the whole one would say something false.
 */
import { useT } from '../../hooks/useT';
import { RunningTail } from './RunningTail';
import '../../lib/i18n-live-words';

export function FileBeingWritten({ filePath, text, linesAbove = 0, side }: { filePath: string; text?: string; linesAbove?: number; side?: 'before' | 'after' }) {
  const tr = useT();
  const lines = text ? linesAbove + text.replace(/\n$/, '').split('\n').length : 0;
  const said = text
    ? `${side ? `${tr(side === 'before' ? 'tool.writingFile.before' : 'tool.writingFile.after')}, ` : ''}${tr('tool.writingFile.lines', { n: lines })}`
    : tr('tool.writingFile');
  return (
    <div className="space-y-1">
      <div className="flex text-mini font-mono text-app-text-secondary">
        {filePath && <span data-testid="tool-call-args" className="min-w-0 truncate">{filePath}</span>}
        <span data-testid="file-writing-status" className="flex-shrink-0 whitespace-pre tabular-nums text-app-text-muted">{filePath ? ' · ' : ''}{said}</span>
      </div>
      {text && <RunningTail text={text} testId="file-writing-tail" moreAbove={false} />}
    </div>
  );
}
