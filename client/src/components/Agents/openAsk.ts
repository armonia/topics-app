/** Where a question of «Now» is answered: its chat, its terminal or its card. */
import type { Ask } from '../../lib/agentsNeed';
import { openChatSubject, openSubject } from '../../lib/openSubject';
import { openTaskInApp } from '../../lib/openTaskLink';

export function openAsk({ opens }: Ask): void {
  if (opens.kind === 'card') openTaskInApp({ taskId: opens.id });
  else if (opens.kind === 'item') openSubject(opens.item);
  else openChatSubject(opens.subject, opens.title);
}
