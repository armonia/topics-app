/**
 * A board recurrence written through its board's door (D5f), which keeps the
 * card's column, labels, prompt and model. Read, switched and removed like any
 * other automation (`lib/scheduledJobs`).
 */
import type { ScheduledCard, ScheduledCardInput } from '../../../shared/scheduled-cards';
import { req } from './board';

export type { ScheduledCardInput } from '../../../shared/scheduled-cards';

const encode = encodeURIComponent;

export const scheduledCardsApi = {
  update: (projectId: string, id: string, body: ScheduledCardInput) =>
    req<ScheduledCard>(`/boards/${encode(projectId)}/scheduled-cards/${encode(id)}`, { method: 'PATCH', personGesture: true, body: JSON.stringify(body) }),
};
