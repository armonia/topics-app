/** The one select of a notice type: a sound, or none. */
import type { NoticeSoundId, NoticeType } from '../../../../shared/notice-routing';
import type { NoticePreferenceView } from '../../lib/apiNotices';

export const NO_SOUND = 'none';

/** The words the bell heads each group with: the same type has one name. */
export const NOTICE_TYPE_WORDS: Record<NoticeType, string> = {
  decide: 'inbox.section.waiting',
  broken: 'bell.group.broken',
  quota: 'bell.group.quota',
  look: 'bell.group.look',
  finished: 'inbox.section.finished',
};

export function soundChoice(preference: NoticePreferenceView): string {
  return preference.sound.on ? preference.sound.id : NO_SOUND;
}

/** Choosing «none» keeps the sound picked before, so switching it back on finds it. */
export function soundPatch(choice: string): { on: false } | { on: true; id: NoticeSoundId } {
  return choice === NO_SOUND ? { on: false } : { on: true, id: choice as NoticeSoundId };
}
