import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { addCatalogue } from '../../lib/i18n';
import BRAKES_IT from '../../lib/i18n-brakes-it';
import BRAKES_EN from '../../lib/i18n-brakes-en';
import { resumeNow, useHeatClock, useMachineHeat } from '../../state/machineHeat';
import { useTurnQueued } from '../../state/turnQueued';
import { heatWait } from '../../../../shared/machine-heat-words';
import { Button } from '../../ui/primitives/Button';

addCatalogue('it', BRAKES_IT);
addCatalogue('en', BRAKES_EN);

/** The one line of a chat that is waiting: its own turn for a place, or its command for the computer to cool. */
export function TurnQueuedStrip({ sessionKey, title = '' }: { sessionKey: string | null; title?: string }) {
  const tr = useT();
  const queuedOn = useTurnQueued(sessionKey);
  const heat = useMachineHeat();
  const now = useHeatClock(heat);
  const [failed, setFailed] = useState(false);
  const paused = !!sessionKey && heat.paused.some((p) => p.sessionKey === sessionKey);
  if (!sessionKey || (!queuedOn && !paused)) return null;
  const text = heat.level > 0 ? heatWait(heat, now, tr) : tr('chat.turnQueued', { machine: queuedOn ?? heat.machine });
  return (
    <div data-testid="turn-queued-strip" className={`${CHAT_STRIP_NEUTRAL} flex items-center gap-2 px-3 py-1.5 text-mini flex-shrink-0`} role="status">
      <span className="min-w-0 flex-1">{failed ? tr('heat.resumeFailed') : text}</span>
      <Button variant="outline" size="sm" testId="turn-queued-resume" className="coarse:h-11" ariaLabel={tr('heat.resumeNamed', { title })}
        onClick={() => { void resumeNow(sessionKey).then((ok) => setFailed(!ok)); }}>
        {tr('heat.resume')}
      </Button>
    </div>
  );
}
