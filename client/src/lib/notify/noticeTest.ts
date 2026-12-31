/**
 * «Send a test» as a window of the Mac answers it: draw the banner, play the
 * sound, and say what really happened. The same switches as a real notice
 * (`useCompletionNotifier`), each one with its own answer.
 */
import type { NoticeSound, NoticeTestOutcome } from '../../../../shared/notice-routing';

interface NoticeTestDeps {
  notificationsEnabled: boolean;
  notificationsSound: boolean;
  focusSilencing: boolean;
  /** False when the system would drop the banner. */
  bannersAllowed: () => Promise<boolean>;
  show: () => void;
  play: (sound: NoticeSound) => Promise<boolean>;
}

export async function runNoticeTest(sound: NoticeSound | null, deps: NoticeTestDeps): Promise<{ banner: NoticeTestOutcome; sound: NoticeTestOutcome }> {
  if (!deps.notificationsEnabled) return { banner: 'off', sound: 'off' };
  if (deps.focusSilencing) return { banner: 'do_not_disturb', sound: 'do_not_disturb' };
  const allowed = await deps.bannersAllowed();
  if (allowed) deps.show();
  const played: NoticeTestOutcome = !sound || !deps.notificationsSound ? 'off' : await deps.play(sound) ? 'delivered' : 'failed';
  return { banner: allowed ? 'delivered' : 'denied', sound: played };
}
