/**
 * Unsaved edits of a file open in an editor, over the field drafts: the text
 * survives a reload, a restart and the pane being dropped while the person is
 * on other projects. A draft exists only while it differs from the disk.
 */
import { fieldDraftKeys, getFieldDraft, setFieldDraft } from './textDrafts';

const PREFIX = 'file:';

/** Files that hold passwords or keys by their name: never copied to storage. */
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|\.npmrc|\.netrc|id_(rsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx)|([^/]*[._-])?(secrets?|credentials?)([._-][^/]*)?)$/i;

const keyOf = (path: string): string | null => (SECRET_FILE.test(path) ? null : PREFIX + path);

export function fileDraft(path: string): string | null {
  const key = keyOf(path);
  return key ? getFieldDraft(key) : null;
}

/** `text` is what the editor holds, `disk` what the file holds. */
export function keepFileDraft(path: string, text: string, disk: string): void {
  const key = keyOf(path);
  if (key) setFieldDraft(key, text === disk ? null : text);
}

/** With `saved`, only if nothing was typed since it was sent (exact: a file's blanks count). */
export function dropFileDraft(path: string, saved?: string): void {
  const key = keyOf(path);
  if (key && (saved === undefined || getFieldDraft(key) === saved)) setFieldDraft(key, null);
}

/** The files under `root` with unsaved edits. */
export function draftedFiles(root: string): string[] {
  return fieldDraftKeys(`${PREFIX}${root.replace(/\/+$/, '')}/`).map((key) => key.slice(PREFIX.length));
}
