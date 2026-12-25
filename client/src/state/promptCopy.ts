import type { PromptEntry } from '../../../shared/prompt-index';

/**
 * The prompts above the loaded page, kept on the device: the list is there in
 * the first frame, before the server answers. Bounded, because it shares its
 * quota with drafts and queued messages: the newest prompts of the last chats.
 */
const PREFIX = 'chat-prompts-';
const RECENT_KEY = 'chat-prompts-recent';
const MAX_CHATS = 8;
const MAX_PROMPTS = 300;

function isEntry(p: unknown): p is PromptEntry {
  const e = p as Partial<PromptEntry> | null;
  return !!e && typeof e.id === 'string' && typeof e.n === 'number' && typeof e.at === 'number' && typeof e.text === 'string';
}

function readArray(key: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function readPromptCopy(sessionKey: string): PromptEntry[] {
  return readArray(PREFIX + sessionKey).filter(isEntry);
}

export function writePromptCopy(sessionKey: string, prompts: readonly PromptEntry[]): void {
  try {
    const next = JSON.stringify(prompts.slice(-MAX_PROMPTS));
    if (localStorage.getItem(PREFIX + sessionKey) !== next) localStorage.setItem(PREFIX + sessionKey, next);
    const recent = [sessionKey, ...readArray(RECENT_KEY).filter((k): k is string => typeof k === 'string' && k !== sessionKey)];
    for (const old of recent.splice(MAX_CHATS)) localStorage.removeItem(PREFIX + old);
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    // Quota or storage denied: the next opening asks the server, nothing is lost.
  }
}
