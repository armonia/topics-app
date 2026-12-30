import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { CHAT_STRIP_NEUTRAL, CHAT_STRIP_ROW } from '../../lib/chatStripStyles';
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
  // A turn in line does not wait for the job that weighs: it starts as soon as there is room.
  const text = paused ? heatWait(heat, now, tr) : tr('chat.turnQueued', { machine: queuedOn ?? heat.machine });
  return (
    <div data-testid="turn-queued-strip" className={`${CHAT_STRIP_NEUTRAL} flex-shrink-0`} role="status">
      <div className={`${CHAT_STRIP_ROW} text-mini`}>
        <span className="min-w-0 flex-1 truncate" title={failed ? undefined : text}>{failed ? tr('heat.resumeFailed') : text}</span>
        {/* Its height is inside the row's own padding: the strip is as tall as the others of the chat. */}
        <Button variant="ghost" size="sm" testId="turn-queued-resume" className="-my-1.5 flex-none coarse:h-11" label={tr('heat.resumeNamed', { title })}
          onClick={() => { void resumeNow(sessionKey).then((ok) => setFailed(!ok)); }}>
          {tr('heat.resume')}
        </Button>
      </div>
    </div>
  );
}
