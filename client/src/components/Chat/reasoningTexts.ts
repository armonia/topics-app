import type { ContentBlock } from '../../types';

/** The reasoning a message carries, from its blocks or from the flat field. */
export function reasoningTextsOf(message: { thinking?: string | null; blocks?: readonly ContentBlock[] | null }): string[] {
  const fromBlocks = (message.blocks ?? []).flatMap((b) => (b.kind === 'thinking' ? [b.text] : []));
  if (fromBlocks.length) return fromBlocks;
  return message.thinking ? [message.thinking] : [];
}
