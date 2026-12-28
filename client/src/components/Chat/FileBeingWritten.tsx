/**
 * A file while the model writes it (CHAT-TOOL-19): how many lines have arrived,
 * and the last of them. Which file it is, the row above already says.
 *
 * The room of a full tail is there from the first frame, so what is under the
 * card moves once, when it opens, and never while the text arrives.
 *
 * A call cut halfway keeps this shape: what it holds is a piece of the file, and
 * drawing it as the whole one would say something false.
 */
import { useT } from '../../hooks/useT';
import { RunningTail } from './RunningTail';
import '../../lib/i18n-live-words';

export function FileBeingWritten({ text = '', linesAbove = 0, side }: { text?: string; linesAbove?: number; side?: 'before' | 'after' }) {
  const tr = useT();
  const lines = text ? linesAbove + text.replace(/\n$/, '').split('\n').length : 0;
  const said = !text ? tr('tool.writingFile') : lines === 1 ? tr('tool.writingFile.line') : tr('tool.writingFile.lines', { n: lines });
  return (
    <div className="space-y-1">
      <div data-testid="file-writing-status" className="text-mini tabular-nums text-app-text-muted">
        {text && side ? `${tr(side === 'before' ? 'tool.writingFile.before' : 'tool.writingFile.after')}, ` : ''}{said}
      </div>
      <RunningTail text={text} testId="file-writing-tail" moreAbove={false} reserve />
    </div>
  );
}
