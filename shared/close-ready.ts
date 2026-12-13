/**
 * Does a final assistant message tell the person the chat can be closed?
 *
 * One reading, shared by the client (the "Archive the chat" button under the
 * last answer) and anything else that needs the same verdict. The agent's
 * closing report says either "puoi chiuderla" or "non chiuderla: <what waits>"; // allow-italian: quoted agent phrase
 * a report that says it can be closed but ends by asking the person something
 * contradicts itself, so it does not count (card 36b16d40).
 */

// allow-italian: the closing-report phrases are the protocol the agents write
const CAN_CLOSE = /\bpuoi chiuderla\b|\byou can close (?:it|this chat)\b/i;
// allow-italian: the closing-report phrases are the protocol the agents write
const KEEP_OPEN = /\bnon chiuderla\b|\bdon'?t close (?:it|this chat)\b/i;
// allow-italian: the decision block heading used by the agents
const DECISION_BLOCK = /^\s{0,3}(?:#{1,6}\s*|\*\*)?da decidere\b/im;

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
}

/** The last line with words, minus markdown decoration and trailing closers. */
function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').replace(/[*_~)\]"'»”\s]+$/g, '');
}

export function isCloseReady(text: string | null | undefined): boolean {
  if (!text) return false;
  const prose = stripCode(text);
  if (!CAN_CLOSE.test(prose) || KEEP_OPEN.test(prose)) return false;
  if (DECISION_BLOCK.test(prose)) return false;
  return !lastLine(prose).endsWith('?');
}
