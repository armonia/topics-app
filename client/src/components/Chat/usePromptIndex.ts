import { useEffect, useMemo, useState } from 'react';
import { searchApi } from '../../lib/api';
import { readPromptCopy, writePromptCopy } from '../../state/promptCopy';
import { excerptMemo, mergePrompts, type PromptEntry } from '../../../../shared/prompt-index';
import type { ChatMessage } from '../../types';

export interface PromptIndex {
  /** Every prompt, oldest first: number `n` is at `n - 1` (`mergePrompts`). */
  prompts: PromptEntry[];
  /** Prompt id -> its row in the list, for those loaded. */
  rowOf: ReadonlyMap<string, number>;
  /** Row of the list -> number of the prompt it answers (its own, for a prompt); 0 above the first known. */
  numberAt: Int32Array;
}

/**
 * The person's prompts of a chat (CHAT-MYPROMPTS-01): the loaded rows, plus the
 * server's light list for what is above the loaded page. A guest is refused by
 * the server and walks through the loaded ones.
 */
export function usePromptIndex(sessionKey: string, items: readonly ChatMessage[], numbers: ReadonlyMap<string, number>, partial: boolean): PromptIndex {
  const copy = useMemo(() => readPromptCopy(sessionKey), [sessionKey]);
  const [answer, setAnswer] = useState<{ key: string; prompts: PromptEntry[] } | null>(null);
  // Not `answer?.key === sessionKey`: a chat bound to a project can arrive without its
  // key, and with no answer yet the two undefined would match.
  const above = answer && answer.key === sessionKey ? answer.prompts : copy;

  // eslint-disable-next-line react-hooks/exhaustive-deps -- a chat's memory goes with the chat
  const excerpt = useMemo(() => excerptMemo(), [sessionKey]);
  const loaded = useMemo(() => {
    const prompts: PromptEntry[] = [];
    const rowOf = new Map<string, number>();
    const numberAt = new Int32Array(items.length);
    let current = 0;
    items.forEach((m, row) => {
      const n = numbers.get(m.id);
      if (n !== undefined) {
        if (current === 0) numberAt.fill(n - 1, 0, row);
        current = n;
        rowOf.set(m.id, row);
        prompts.push({ id: m.id, n, at: Date.parse(m.timestamp) || 0, text: excerpt(m.id, m.content ?? '') });
      }
      numberAt[row] = current;
    });
    return { prompts, rowOf, numberAt };
  }, [items, numbers, excerpt]);

  const missingAbove = partial && loaded.prompts[0]?.n !== 1;
  useEffect(() => {
    if (!missingAbove) return;
    let stale = false;
    searchApi.historyPrompts(sessionKey).then(({ prompts }) => {
      if (stale) return;
      setAnswer({ key: sessionKey, prompts });
      writePromptCopy(sessionKey, prompts);
    }, () => { /* offline or a guest: the loaded prompts stay reachable */ });
    return () => { stale = true; };
  }, [sessionKey, missingAbove]);

  return useMemo(() => ({ prompts: mergePrompts(above, loaded.prompts), rowOf: loaded.rowOf, numberAt: loaded.numberAt }), [above, loaded]);
}
