import '../../lib/i18n-browser-tab-words';
import { PanelRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { reopenTopicBrowserWindow } from './topicBrowserWindowLazy';

/**
 * THE WAY BACK IN, when the window is hidden but its pages are still alive.
 *
 * It sits at the TOP RIGHT of the topic area, not in a bar: a standalone
 * topic has no bar of its own. It used to be a fixed
 * pill above the composer, where it covered 11px of the send button: the
 * way back into the browser must not stand on the way to send a message.
 *
 * `top-11` AND NOT `top-1`, WHICH IS WHERE THE HOVER TOOLBAR LIVES.
 *
 * The transcript leaves a band free above its first message for that
 * message's action toolbar (`bottom-full` on the bubble), and for a user
 * message the toolbar is right-aligned: measured at 1280, the bar landed at
 * x 1102..1260 / y 76.5..110.5 and this button at x 1248..1272 / y 78..102,
 * a 7 px bite out of the toolbar's delete action, «Elimina il messaggio». allow-italian: quoted UI label
 * The button on top won (z-20 over the toolbar's z-10): a delete nobody
 * could click.
 *
 * Sideways there is no room: only 20 px separate the toolbar's right edge
 * from the pane's, and this button is 24 px wide. So it moves DOWN, by the
 * least the measurement allows — `top-10` (40 px) still leaves 3.5 px, and
 * `top-11` (44 px) clears the toolbar by 7.5 px.
 *
 * On a tablet the transcript is as wide as its pane, so there the button lay
 * on the lines it passes. Under a finger the rows leave it a margin
 * (`--chat-gutter-end`, index.css) and it is 32 across, 44 to the touch.
 */
export function TopicBrowserReopen({ topicId }: { topicId: string }) {
  const t = useT();
  return (
    <div data-browser-reopen="" className="absolute top-11 right-2 z-20">
      <button
        data-testid="topic-browser-reopen"
        type="button"
        onClick={() => reopenTopicBrowserWindow(topicId)}
        title={t('topicBrowser.reopen')}
        aria-label={t('topicBrowser.reopen')}
        className="w-6 h-6 md:pointer-coarse:size-8 tap-expand flex items-center justify-center rounded border border-app-border bg-surface text-app-text-tertiary hover:text-app-text shadow-sm"
      >
        <PanelRight size={13} />
      </button>
    </div>
  );
}
