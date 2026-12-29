import { ROTATION_STRATEGIES } from '../../lib/accountQuotas';
import type { Tr } from './accountCardParts';

/** The name of a rotation strategy; one this build does not know keeps its own id. */
export function strategyLabel(id: string, tr: Tr): string {
  return (ROTATION_STRATEGIES as readonly string[]).includes(id) ? tr(`accounts.strategy.${id}`) : id;
}
