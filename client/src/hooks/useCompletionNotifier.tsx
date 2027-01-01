import { useEffect, useRef } from 'react';
import type { AppSettings, WSMessage } from '../types';
import { useRefMirror } from './useRefMirror';
import { shellKind } from '../lib/shell';
import { notificationStatus, notifyNative, webNotificationPermission } from '../lib/shell/app';
import { answerNoticeTest } from '../lib/apiNoticeAnswer';
import { describeNativeNotifications } from '../lib/notificationStatus';
import { loadNoticeSamples, playNoticeSound } from '../lib/notify/noticeSound';
import { runNoticeTest } from '../lib/notify/noticeTest';
import { noticeChannelOfDevice } from '../../../shared/notice-routing';
import { initFocusStatus, isFocusSilencing } from '../lib/shell/focus';
import { bannerClaimant, claimMessageBanner } from '../lib/notify/messageBannerClaim';
import { announceBannerOf, createAnnounceLedger, ringSoundOf } from '../lib/notify/announceBanner';
import { isPushSubscribed } from '../state/pushDevice';
import { whenIdle } from '../lib/whenIdle';

interface CompletionNotifierProps {
  /** WS subscription registrar from useWebSocket().onMessage. */
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  /** Live AppSettings: `notificationsEnabled`, `notificationsSound`,
   *  `notifyEvenWhenFocused` gate the banner and the tone. */
  settings: AppSettings;
}

/** Whether the system would show a banner of ours: the shell's own reading, or the browser's permission. */
async function bannersAllowed(): Promise<boolean> {
  if (shellKind === 'tauri') return describeNativeNotifications(await notificationStatus()).health !== 'broken';
  return webNotificationPermission() === 'granted';
}

/** A computer or a phone: the channel of the preferences this device follows. */
const DEVICE = shellKind === 'tauri' ? 'mac' : noticeChannelOfDevice(typeof navigator === 'undefined' ? null : navigator.userAgent);

/**
 * THE BANNERS OF THIS WINDOW, from the server's announces only
 * (notifications-redesign, design section 10.2, ATTN-11).
 *
 * The server decides once, at a new epoch of a subject, whether it is
 * announced, with which words and buttons (PUSH-04), and leaves out a subject
 * silenced, archived or of a board agent (MUTE-01). It writes the history row
 * too: this hook writes no row any more. What is left here:
 *   - `announceBannerOf`: live, wanted on this channel by the person's notice
 *     preferences (`announce.route`, decided on the server), an epoch this window has not announced, the
 *     master switch, born seen only with «notify even when focused», and the
 *     push's own voice on a device subscribed to it;
 *   - the claim between windows on `subject#epoch`: two windows, the main one
 *     hidden in the tray included, deliver ONE banner;
 *   - Do Not Disturb (QUIET-01): the shell reads the focus state, the server
 *     cannot, so the gate stays where the reading is. It stops the Mac's
 *     banner, never the push to the phone.
 *
 * Gone: the branches on `session:state`, `stream:end`, `message:new`,
 * `terminal:activity`, `task:review-ready` and `task:parked`. Each one made
 * its own decision on a different subset of the facts, and together they rang
 * "your turn" for a chat waiting on its background work and then again for
 * every woken turn (BG-2, D1), and rang the chat in front with the setting off
 * (defect D).
 */
// eslint-disable-next-line react-refresh/only-export-components -- hook colocated with its renderless bridge component (CompletionNotifierBridge); idiomatic and the bridge is the sole consumer
export function useCompletionNotifier({ onWSMessage, settings }: CompletionNotifierProps): void {
  // Arm the Focus/DND gate. Installs the push hook the native watcher calls and
  // does one eager query; idempotent and a no-op off Tauri (web keeps the safe
  // "notify normally" default). See lib/shell/focus.ts.
  useEffect(() => {
    initFocusStatus();
    whenIdle(() => { loadNoticeSamples().catch(() => { /* asked again by the first sound */ }); });
  }, []);

  const settingsRef = useRefMirror(settings);
  // The highest epoch this window announced, per subject. `attention:init`
  // seeds it, so a reload, a reconnect or a new window never rings.
  const ledgerRef = useRef(createAnnounceLedger());

  useEffect(() => onWSMessage((msg) => {
    if (msg.type === 'notice:test') {
      // The phone's test is its push; a computer subscribed to push gets one too.
      if (DEVICE !== 'mac' || isPushSubscribed()) return;
      void claimMessageBanner(`notice-test:${msg.id}`, bannerClaimant()).then(async (won) => {
        if (!won) return;
        const outcome = await runNoticeTest(msg.sound, {
          notificationsEnabled: !!settingsRef.current.notificationsEnabled,
          notificationsSound: !!settingsRef.current.notificationsSound,
          focusSilencing: isFocusSilencing(),
          bannersAllowed,
          show: () => { notifyNative(msg.title, msg.body, { silent: true, tag: 'notice-test' }); },
          play: playNoticeSound,
        });
        await answerNoticeTest(msg.id, outcome);
      }).catch(() => { /* no answer: the server says no device heard it */ });
      return;
    }
    if (msg.type === 'notice:ring') {
      const sound = ringSoundOf(msg, {
        notificationsEnabled: !!settingsRef.current.notificationsEnabled,
        notificationsSound: !!settingsRef.current.notificationsSound,
        device: DEVICE,
      });
      if (!sound) return;
      void claimMessageBanner(`notice-ring:${msg.id}`, bannerClaimant()).then((won) => {
        if (won && !isFocusSilencing()) void playNoticeSound(sound);
      });
      return;
    }
    if (msg.type !== 'attention:init' && msg.type !== 'attention:updated') return;
    const cfg = settingsRef.current;
    const banner = announceBannerOf(msg, {
      notificationsEnabled: !!cfg.notificationsEnabled,
      notifyEvenWhenFocused: !!cfg.notifyEvenWhenFocused,
      pushSubscribed: isPushSubscribed(),
      device: DEVICE,
    }, ledgerRef.current);
    if (!banner) return;
    void claimMessageBanner(banner.claimKey, bannerClaimant()).then((won) => {
      if (!won || isFocusSilencing()) return;
      notifyNative(banner.title, banner.body, { silent: true, target: banner.target, tag: banner.tag, actions: banner.actions });
      if (banner.sound && settingsRef.current.notificationsSound) void playNoticeSound(banner.sound);
    });
  }), [onWSMessage, settingsRef]);
}

/**
 * Renderless component that wires up `useCompletionNotifier`.
 */
export function CompletionNotifierBridge(props: CompletionNotifierProps) {
  useCompletionNotifier(props);
  return null;
}
