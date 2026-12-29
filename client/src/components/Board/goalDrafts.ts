/**
 * What was typed or attached on a version and not sent. It survives closing the
 * panel, as long as the window does.
 */
import type { StagedAttachment } from '../../lib/attachments';

export const goalDrafts = new Map<string, { text: string; attachments: StagedAttachment[] }>();

/** A renamed version is another key: its unsent comment goes with it. */
export function moveDraft(from: string, to: string): void {
  const draft = goalDrafts.get(from);
  if (!draft || from === to) return;
  goalDrafts.delete(from);
  goalDrafts.set(to, draft);
}
