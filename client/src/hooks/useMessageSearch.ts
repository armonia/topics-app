/** The messages that contain a text, asked of the server while it is typed. */
import { useEffect, useState } from 'react';
import type { SearchResult } from '../types';
import { searchApi } from '../lib/api';

const WAIT_MS = 120;
const MAX = 20;

export interface MessageSearch {
  /** The text these hits answer: rows of an earlier one are never shown. */
  of: string;
  hits: readonly SearchResult[];
  loading: boolean;
  /** A search that failed is not an empty one, and says so. */
  failed: boolean;
}

const NOTHING: MessageSearch = { of: '', hits: [], loading: false, failed: false };

export function useMessageSearch(text: string, enabled: boolean): MessageSearch {
  const query = enabled && text.trim().length >= 2 && !text.includes('\n') ? text.trim() : '';
  const [state, setState] = useState<MessageSearch>(NOTHING);
  useEffect(() => {
    if (!query) return;
    // Clearing the timer cannot recall a request already sent: an older one
    // answering last must not write under the new text.
    let stale = false;
    const timer = setTimeout(() => {
      searchApi.search(query, MAX).then(
        ({ results }) => { if (!stale) setState({ of: query, hits: results.filter((r) => r.topicId), loading: false, failed: false }); },
        () => { if (!stale) setState({ of: query, hits: [], loading: false, failed: true }); },
      );
    }, WAIT_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [query]);
  if (!query) return NOTHING;
  return state.of === query ? state : { of: query, hits: [], loading: true, failed: false };
}
