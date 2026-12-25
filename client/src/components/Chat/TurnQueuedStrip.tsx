import { useState } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { addCatalogue } from '../../lib/i18n';
import BRAKES_IT from '../../lib/i18n-brakes-it';
import BRAKES_EN from '../../lib/i18n-brakes-en';
import { resumeNow, useMachineHeat } from '../../state/machineHeat';
import { useTurnQueued } from '../../state/turnQueued';
import { heatView } from '../Board/heatText';

addCatalogue('it', BRAKES_IT);
addCatalogue('en', BRAKES_EN);

/** The one line of a chat that is waiting: its own turn for a place, or its command for the computer to cool. */
export function TurnQueuedStrip({ sessionKey }: { sessionKey: string | null }) {
  const tr = useT();
  const locale = useLocale();
  const queuedOn = useTurnQueued(sessionKey);
  const heat = useMachineHeat();
  const [failed, setFailed] = useState(false);
  const paused = !!sessionKey && heat.paused.some((p) => p.sessionKey === sessionKey);
  if (!sessionKey || (!queuedOn && !paused)) return null;
  // eslint-disable-next-line react-hooks/purity -- the line re-renders on every heat frame and reads the clock on purpose
  const hot = heat.level > 0 ? heatView(heat, Date.now(), tr, locale) : null;
  const text = hot
    ? tr(queuedOn ? 'chat.heatQueued' : 'chat.heatPaused', hot)
    : tr('chat.turnQueued', { machine: queuedOn ?? heat.machine });
  return (
    <div data-testid="turn-queued-strip" className={`${CHAT_STRIP_NEUTRAL} flex items-center gap-2 px-3 py-1.5 text-mini flex-shrink-0`} role="status">
      <span className="min-w-0 flex-1">{failed ? tr('heat.resumeFailed') : text}</span>
      <button
        type="button"
        data-testid="turn-queued-resume"
        onClick={() => { void resumeNow(sessionKey).then((ok) => setFailed(!ok)); }}
        className="inline-flex h-6 shrink-0 items-center rounded border border-app-border px-2.5 text-mini text-app-text hover:bg-app-hover coarse:h-11"
      >
        {tr('heat.resume')}
      </button>
    </div>
  );
}
