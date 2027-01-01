/** The sound of a notice type as the page offers it: the nine, none, and the person's own. */
import { NOTICE_SOUND_IDS, OWN_SOUND_ID, type NoticeSoundId, type NoticeType } from '../../../../shared/notice-routing';
import type { NoticePreferenceView } from '../../lib/apiNotices';

export const NO_SOUND = 'none';
export type SoundChoice = NoticeSoundId | typeof NO_SOUND;

/** The words the bell heads each group with: the same type has one name. */
export const NOTICE_TYPE_WORDS: Record<NoticeType, string> = {
  decide: 'inbox.section.waiting',
  broken: 'bell.group.broken',
  quota: 'bell.group.quota',
  look: 'bell.group.look',
  finished: 'inbox.section.finished',
};

export function soundChoice(preference: NoticePreferenceView): SoundChoice {
  return preference.sound.on ? preference.sound.id : NO_SOUND;
}

/** Choosing «none» keeps the sound picked before, so switching it back on finds it. */
export function soundPatch(choice: SoundChoice): { on: false } | { on: true; id: NoticeSoundId } {
  return choice === NO_SOUND ? { on: false } : { on: true, id: choice };
}

/** The cards in order. The person's own is there only once they gave a file. */
export function soundCards(ownSound: string | null): SoundChoice[] {
  return [...NOTICE_SOUND_IDS, NO_SOUND, ...(ownSound === null ? [] : [OWN_SOUND_ID] as const)];
}

/** A file carries the name the person gave it, every other sound has words of its own. */
export function soundName(choice: SoundChoice, ownSound: string | null, tr: (key: string) => string): string {
  return choice === OWN_SOUND_ID && ownSound !== null ? ownSound : tr(`settingsPage.sound.${choice}`);
}
