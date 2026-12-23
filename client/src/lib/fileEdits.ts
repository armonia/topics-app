/**
 * A file open in an editor that can write it: open, save, keep or throw away
 * (WINDOW-08). The only door to `filesApi.save`, so an editor cannot write a
 * file without its unsaved text being kept (`fileEdits.test.ts`).
 *
 * A save says which text it started from. If the file holds another one by then
 * nothing is written, and the person sees both versions.
 */
import { filesApi } from './api';
import { API_BASE, ApiError, readErrorBody } from './apiBase';
import { apiFetch } from './shell/net';
import { writeFileContentCache } from './fileContentCache';
import type { UnsavedText } from './unsavedText';

export interface FileSource {
  /** The real path. */
  file: string;
  openAs: string;
  /** What the file holds, as far as this editor knows: unsaved = different from it. */
  base: string;
  /** Without `expected` it writes whatever the file holds by now. */
  write: (text: string, expected?: string) => Promise<unknown>;
  saving: Promise<unknown>;
}

/** What the person has to know about the text on show. */
export type FileNotice =
  | { kind: 'restored' }
  | { kind: 'unprotected' }
  /** `disk`: what the file holds now, `null` when it is gone. */
  | { kind: 'conflict'; disk: string | null };

export interface OpenedFile { source: FileSource; text: string; notice: FileNotice | null }

export const fileChanged = (current: string | null) => new ApiError(409, 'File changed on disk', { code: 'file_changed', current });

/** The text, and the real path of the file it came from. An HTML page is read
 *  through `/preview/`, which has no 100KB limit. */
async function read(path: string, html: boolean): Promise<{ text: string; file: string }> {
  const response = await apiFetch(html ? `/preview${path}` : `${API_BASE}/files/content?path=${encodeURIComponent(path)}`);
  if (!response.ok) {
    if (html) throw new ApiError(response.status, `HTTP ${response.status}`);
    const { message, extra } = readErrorBody(await response.text(), response.statusText);
    throw new ApiError(response.status, message, extra);
  }
  const real = response.headers.get('X-Real-Path');
  return { text: await response.text(), file: real ? decodeURIComponent(real) : path };
}

/** The text of the file, or the one left unsaved of it. */
export async function openFile(unsaved: UnsavedText, path: string, html = false): Promise<OpenedFile> {
  const { text, file } = await read(path, html);
  const write = async (next: string, expected?: string) => {
    await filesApi.save(path, next, expected);
    if (!html) writeFileContentCache(path, next);
  };
  if (!html) writeFileContentCache(path, text);
  const source: FileSource = { file, openAs: path, base: text, write, saving: Promise.resolve() };
  return (await openLeft(unsaved, source)) ?? { source, text, notice: null };
}

/** The unsaved text of this file whose editor is gone, if there is one. An editor
 *  that is already open asks for its `ownPlace` only: text typed inside the
 *  "File" tab goes back there, not to a tab of the same file nobody is looking at. */
export async function openLeft(unsaved: UnsavedText, source: FileSource, ownPlace = false): Promise<OpenedFile | null> {
  const disk = source.base;
  const left = await unsaved.takeOver(source.file, source.openAs, ownPlace);
  if (!left) return null;
  // Saved while its window was closing, or written the same by someone else.
  if (left.text === disk) { unsaved.settle(source.openAs); return null; }
  return {
    source: { ...source, base: left.base },
    text: left.text,
    notice: left.base === disk ? { kind: 'restored' } : { kind: 'conflict', disk },
  };
}

/** At every change of the text, and what the notice becomes. */
export function typed(unsaved: UnsavedText, source: FileSource, text: string, notice: FileNotice | null): FileNotice | null {
  const kept = unsaved.typed(source.file, source.openAs, source.base, text);
  if (notice?.kind === 'conflict') return notice;
  if (!kept) return { kind: 'unprotected' };
  return text === source.base || notice?.kind === 'unprotected' ? null : notice;
}

/** Throws when the file could not be written: its text is still kept. */
export function saveFile(unsaved: UnsavedText, source: FileSource, text: string): Promise<FileNotice | null> {
  // One at a time: the second of two quick saves starts from what the first wrote.
  const run = source.saving.then(async (): Promise<FileNotice | null> => {
    try {
      await source.write(text, source.base);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || e.code !== 'file_changed') throw e;
      return { kind: 'conflict', disk: typeof e.current === 'string' ? e.current : null };
    }
    source.base = text;
    unsaved.saved(source.openAs, text);
    return null;
  });
  source.saving = run.catch(() => null);
  return run;
}

/** «Save my text»: the version on disk was seen, and this one goes over it. */
export async function saveOver(unsaved: UnsavedText, source: FileSource, notice: FileNotice, text: string): Promise<FileNotice | null> {
  if (notice.kind === 'conflict') {
    // Gone from the disk: there is nothing to go over, it is made again.
    if (notice.disk === null) await source.write('');
    source.base = notice.disk ?? '';
  }
  return saveFile(unsaved, source, text);
}

/** The person said yes: the text not saved ends here. What to show instead. */
export function throwAway(unsaved: UnsavedText, source: FileSource, notice: FileNotice | null): string {
  if (notice?.kind === 'conflict') source.base = notice.disk ?? '';
  unsaved.settle(source.openAs);
  return source.base;
}
