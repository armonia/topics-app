/**
 * WHAT THE PERSON WROTE WINS OVER WHAT CAN BE FETCHED AGAIN.
 *
 * `localStorage` has one quota for everything (5,242,880 bytes in WebKit), and
 * most of it is copies that only draw a first frame. When a queued message or
 * a draft does not fit, those copies leave and the write is tried once more.
 *
 * Only two families may leave: `board-rows-cache:*`, then `messages-cache-*`.
 * Queues, drafts, `pane-store-v2`, settings and browser history exist nowhere
 * else, or are not ours to drop.
 */
import { evictCacheSpace } from '../hooks/chatMessageCache';
import { evictBoardRowsCaches } from './boardRowsCache';
import { isQuotaError } from './storageLedger';

/** Freed on top of what the write needs, so the next keystroke does not evict again. */
const SPARE_CHARS = 256 * 1024;

/**
 * Runs `write` (a `setItem` of `chars` characters). On a quota error it frees
 * the rebuildable copies and runs it once more; any other error, or a second
 * refusal, reaches the caller.
 */
export function writeTypedText(chars: number, write: () => void): void {
  try {
    write();
  } catch (e) {
    if (!isQuotaError(e)) throw e;
    // A stored character costs one or two bytes, and freeing one frees at least one.
    const target = chars * 2 + SPARE_CHARS;
    const freed = evictBoardRowsCaches(target);
    if (freed < target) evictCacheSpace(target - freed);
    write();
  }
}
