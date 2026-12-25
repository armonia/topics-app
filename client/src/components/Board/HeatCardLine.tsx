/**
 * THE LINE OF A CARD THAT WAITS FOR THE COMPUTER TO COOL: what it waits for,
 * and «Resume now» for a person. A card waits when the queue is held for heat,
 * its command is paused, or its turn is in line. Calm draws nothing.
 */
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import BRAKES_IT from '../../lib/i18n-brakes-it';
import BRAKES_EN from '../../lib/i18n-brakes-en';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { apiFetch } from '../../lib/shell/net';
import { resumeNow, useHeatClock, useMachineHeat } from '../../state/machineHeat';
import { useTurnQueued } from '../../state/turnQueued';
import { Button } from '../../ui/primitives/Button';
import { heatWait } from '../../../../shared/machine-heat-words';

addCatalogue('it', BRAKES_IT);
addCatalogue('en', BRAKES_EN);

export interface HeatCard {
  id: string;
  projectId: string;
  /** The card's title. */
  text: string;
  status: string;
  assignedTopicId?: string | null;
  queueReason?: { key: string } | null;
}

const sessionOf = (card: HeatCard): string | null => (card.assignedTopicId ? `topic:${card.assignedTopicId.slice(0, 8)}` : null);

/** Whether this card is waiting for the computer: its own queue chip then gives way to the line below. */
// eslint-disable-next-line react-refresh/only-export-components -- the hook reads the same stores as the line in this file
export function useHeatHeld(card: HeatCard): boolean {
  const heat = useMachineHeat();
  const sessionKey = sessionOf(card);
  const queued = useTurnQueued(sessionKey) !== null;
  if (heat.level === 0 || card.status === 'done') return false;
  return card.queueReason?.key === 'board.queue.heat' || queued || heat.paused.some((p) => p.sessionKey === sessionKey);
}

export function HeatCardLine({ card }: { card: HeatCard }) {
  const tr = useT();
  const heat = useMachineHeat();
  const now = useHeatClock(heat);
  const [failed, setFailed] = useState(false);
  const resume = async () => {
    // A card not started yet has no session: the queue starts it.
    if (card.status === 'todo') {
      const res = await apiFetch(`/api/boards/${encodeURIComponent(card.projectId)}/tasks/${encodeURIComponent(card.id)}/start-anyway`, { method: 'POST' }).catch(() => null);
      setFailed(!res?.ok);
      return;
    }
    const sessionKey = sessionOf(card);
    setFailed(!(sessionKey && await resumeNow(sessionKey)));
  };
  return (
    // The click stays here: on the card it would open it.
    <div data-testid="board-heat-card" className="flex w-full min-w-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
      <span className={`min-w-0 flex-1 text-balance text-mini font-medium ${WARNING_TEXT}`}>{failed ? tr('heat.resumeFailed') : heatWait(heat, now, tr)}</span>
      <Button variant="outline" size="sm" testId="board-heat-resume" className="shrink-0 coarse:h-11" ariaLabel={tr('heat.resumeNamed', { title: card.text })}
        onClick={() => { void resume(); }}>
        {tr('heat.resume')}
      </Button>
    </div>
  );
}
