/** Where a question of «Now» is answered: its chat or its terminal. */
import type { Ask } from '../../lib/agentsNeed';
import { openChatSubject, openSubject } from '../../lib/openSubject';

export function openAsk({ opens }: Ask): void {
  if (opens.kind === 'item') openSubject(opens.item);
  else openChatSubject(opens.subject, opens.title);
}
