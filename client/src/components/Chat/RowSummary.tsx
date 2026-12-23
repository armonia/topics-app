/**
 * The parenthesised summary of a tool row. A Shell row gets its command with
 * the hover card and the description beside it (CHAT-USAB-02); a file tool
 * gets its path with the preview card (CHAT-USAB-03).
 */
import type { RefObject } from 'react';
import type { ToolCallDetail } from '../../types';
import { FadedText } from './FadedText';
import { FilePathPreview } from './FilePathPreview';
import { ShellCommandHover } from './ShellCommandHover';
import type { buildToolDisplayLabel } from './toolDetail';

export function RowSummary({ detail, display, summaryRef, streaming }: {
  detail: ToolCallDetail;
  display: ReturnType<typeof buildToolDisplayLabel>;
  summaryRef: RefObject<HTMLSpanElement | null>;
  streaming: boolean;
}) {
  const summaryEl = (
    <span className="min-w-0 flex items-baseline text-mini text-app-text-secondary font-mono" title={detail.type === 'shell' ? undefined : display.tooltip}>
      <span className="flex-shrink-0">(</span>
      <span ref={summaryRef} className="truncate"><FadedText text={display.summary ?? ''} live={streaming} /></span>
      <span className="flex-shrink-0">)</span>
    </span>
  );
  if (detail.type === 'shell') {
    return (
      <>
        <ShellCommandHover command={detail.command} cwd={detail.cwd} exitCode={detail.exitCode}>{summaryEl}</ShellCommandHover>
        {display.secondary && <span data-testid="shell-description" className="ml-2 min-w-0 truncate text-mini text-app-text-muted">{display.secondary}</span>}
      </>
    );
  }
  if ((detail.type === 'read' || detail.type === 'edit' || detail.type === 'write') && detail.filePath) {
    return <FilePathPreview path={detail.filePath}>{summaryEl}</FilePathPreview>;
  }
  return summaryEl;
}
