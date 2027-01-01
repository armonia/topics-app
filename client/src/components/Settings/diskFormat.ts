/** How a size and the time of a measure are written, in the panel and on the Settings page. */
import { formatSize } from '../Browser/downloadsModel';

export const size = (bytes: number) => formatSize(bytes) ?? '';
export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
