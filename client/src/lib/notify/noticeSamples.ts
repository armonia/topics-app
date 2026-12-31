/** What a notice plays, as samples. Out of the start of the app: `noticeSound.ts` loads it when the app is idle. */
import { DEFAULT_NOTICE_SOUND, OWN_SOUND_ID, type NoticeSoundId } from '../../../../shared/notice-routing';
import { noticesApi } from '../apiNotices';
import { noticeSoundSamples, type GeneratedSound } from './noticeSoundSynth';
import { decodeWav } from './ownSound';

/** The samples of a sound. The person's own is asked to the server each time: another window may have changed it. */
export async function samplesOf(id: NoticeSoundId): Promise<Float32Array> {
  if (id === OWN_SOUND_ID) {
    const own = await noticesApi.ownSound().then(decodeWav, () => null);
    // Gone or unreachable: the usual sound, not silence.
    return own ?? noticeSoundSamples(DEFAULT_NOTICE_SOUND.id as GeneratedSound);
  }
  return noticeSoundSamples(id);
}
