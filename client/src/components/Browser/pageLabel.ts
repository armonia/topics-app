import { displayUrl, prettyUrl } from '../../lib/browserNavUrl';

/**
 * The name of a page on its tab. A picture or a video of this machine has no title of its own: the engine makes one from
 * the address, which is the transport's («media 1440×900»), the same on every tab. There the file's name says which.
 */
export function pageLabel(title: string | null | undefined, url: string | null | undefined): string {
  const doc = displayUrl(url ?? '');
  if (doc.startsWith('file://') && (!title || /^media\b/i.test(title))) return doc.slice(doc.lastIndexOf('/') + 1);
  return title || prettyUrl(url ?? '');
}
