import type { ToolCallDetail } from '../../types';

/** A command or a file with no text yet: it is being written, even before its first piece has arrived. */
export function hasNothingWritten(detail: ToolCallDetail): boolean {
  return (detail.type === 'shell' && !detail.command) || (detail.type === 'write' && !detail.content);
}

/** Is there a file's text to show, whole or the piece written so far (CHAT-TOOL-19)? */
export function hasFileText(detail: ToolCallDetail): boolean {
  return detail.type === 'write' ? !!detail.content : detail.type === 'edit' && !!(detail.newString || detail.oldString);
}
