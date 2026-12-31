/** The active thread as a Markdown download, as the chat reads it. */
import type { ChatMessage } from '../../types';
import { readableAnswers } from '../../../../shared/open-questions';
import { collapseRewrites } from './rewrittenReport';

export function exportConversation(topic: { name: string }, currentMessages: readonly ChatMessage[]): void {
  const lines: string[] = [`# ${topic.name}`, ''];
  // As the chat reads it: a report written again goes out once (CHAT-REWRITE-01).
  for (const m of collapseRewrites(currentMessages).messages) {
    const who = m.role === 'user' ? 'You' : 'Assistant';
    const when = m.timestamp ? ` · ${new Date(m.timestamp).toLocaleString()}` : '';
    lines.push(`### ${who}${when}`, '', readableAnswers(m.content || ''), '');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = (topic.name || 'conversation').replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'conversation';
  a.href = url;
  a.download = `${safeName} ${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
