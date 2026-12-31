/**
 * The phrase book of the tools (`shared/tool-phrase.ts`), in a chunk of its own:
 * 40 KB of sentences and of shell reading that the entry does not carry. It is
 * asked for at boot and the first frame waits for it with the panes' chunks
 * (`main.tsx`); past that cap, or offline, a call reads «At work» until it lands.
 */
import type { Doing, Phrase } from '../../../shared/tool-phrase';
import { retryingChunk } from './chunkReloadGuard';

type ToolPhrase = (rawName: string, args: Record<string, unknown> | undefined, learned?: Phrase | null) => Doing;

/** After a load that failed, how long before a sentence asks again. */
const RETRY_MS = 5_000;

const importWords = retryingChunk('toolWordsChunk', async () => {
  // `await import` with its names, not `.then`: knip does not see what a `.then` takes.
  const { toolPhrase } = await import('./toolWordsChunk');
  return { toolPhrase };
});

let phraseBook: ToolPhrase | null = null;
let pending: Promise<void> | null = null;
const listeners = new Set<() => void>();

async function load(): Promise<void> {
  try {
    const { toolPhrase } = await importWords();
    phraseBook = toolPhrase;
    for (const l of listeners) l();
  } catch {
    setTimeout(() => { pending = null; }, RETRY_MS);
  }
}

export function loadToolWords(): Promise<void> {
  return pending ??= load();
}

export function toolWordsReady(): boolean {
  if (!phraseBook) void loadToolWords();
  return phraseBook !== null;
}

/** Tells when the words land. */
export function onToolWords(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** `toolPhrase` once the words are here; until then a call with no category of its own. */
export const toolDoing: ToolPhrase = (rawName, args, learned) => (
  toolWordsReady() ? phraseBook!(rawName, args, learned) : { key: 'any', category: 'other' }
);
