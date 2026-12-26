/**
 * How pictures and project files travel inside a message, for whoever writes
 * one: the composer and the new-tab field (NEWTAB-ARC-05).
 */
import { apiFetch } from './shell/net';
import { filesApi } from './api';
import { readPictureSize, type PendingSize } from '../components/Chat/attachmentSizes';

/** Uploads pasted pictures; `failed` counts the ones the server did not take. */
export async function uploadImages(images: readonly { dataUrl: string; mimeType: string }[]): Promise<{ sized: PendingSize[]; failed: number }> {
  const sized: PendingSize[] = [];
  let failed = 0;
  for (const img of images) {
    try {
      const reading = readPictureSize(img.dataUrl);
      const res = await apiFetch('/api/upload-image', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl: img.dataUrl, mimeType: img.mimeType }) });
      if (res.ok) {
        sized.push([(await res.json()).url as string, reading]);
      } else {
        failed++;
        console.error('[attachments] image upload failed:', res.status, res.statusText);
      }
    } catch (e) {
      failed++;
      console.error('[attachments] image upload failed:', e);
    }
  }
  return { sized, failed };
}

/** The message with its uploaded files named in front of it. */
export function withAttachedFiles(paths: readonly string[], message: string): string {
  if (paths.length === 0) return message;
  return paths.map((p) => `[Attached file: ${p}]`).join('\n') + (message ? '\n' + message : '');
}

/** The message with the content of project files in front of it. */
export async function withContextFiles(paths: readonly string[], message: string): Promise<string> {
  if (paths.length === 0) return message;
  const parts: string[] = [];
  for (const path of paths) {
    try {
      const c = await filesApi.content(path);
      parts.push(`<file path="${path}">\n${c.length > 10000 ? c.slice(0, 10000) + '\n...(truncated)' : c}\n</file>`);
    } catch {
      parts.push(`<file path="${path}">\n(Error reading file)\n</file>`);
    }
  }
  return `[Context files]\n${parts.join('\n\n')}\n[/Context files]\n\n${message}`;
}
