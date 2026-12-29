/**
 * What stands beside a tool row's sentence: the command it ran, the folder of
 * the file, the address (`rowSentence`). Quieter than the sentence and the
 * first to give up room; a command still opens its card on hover
 * (CHAT-USAB-02), a file its preview (CHAT-USAB-03). A row with no sentence of
 * its own keeps its subject in brackets after the name.
 */
import type { RefObject } from 'react';
import type { ToolCallDetail } from '../../types';
import { FadedText } from './FadedText';
import { FilePathPreview } from './FilePathPreview';
import { ShellCommandHover } from './ShellCommandHover';

export function RowSummary({ detail, text, tooltip, plain, summaryRef, streaming }: {
  detail: ToolCallDetail;
  text: string;
  tooltip?: string;
  /** Beside a sentence: no brackets, muted. */
  plain: boolean;
  summaryRef: RefObject<HTMLSpanElement | null>;
  streaming: boolean;
}) {
  const summaryEl = (
    <span className={`min-w-0 flex items-baseline text-mini font-mono ${plain ? 'ml-1 shrink-[999] text-app-text-muted' : 'text-app-text-secondary'}`} title={detail.type === 'shell' ? undefined : tooltip}>
      {!plain && <span className="flex-shrink-0">(</span>}
      <span ref={summaryRef} className="truncate"><FadedText text={text} live={streaming} /></span>
      {!plain && <span className="flex-shrink-0">)</span>}
    </span>
  );
  if (detail.type === 'shell') return <ShellCommandHover command={detail.command} cwd={detail.cwd} exitCode={detail.exitCode}>{summaryEl}</ShellCommandHover>;
  if ((detail.type === 'read' || detail.type === 'edit' || detail.type === 'write') && detail.filePath) {
    return <FilePathPreview path={detail.filePath}>{summaryEl}</FilePathPreview>;
  }
  return summaryEl;
}
