/**
 * The click on a health problem: opens the place `healthTarget` chose. Apart
 * from `systemNav` because it also opens the user menu, which imports it.
 */
import { openUserMenu } from '../../lib/openUserMenu';
import { openAgentPlace, openSystemPlace, type HealthPlace } from './systemNav';

export function openHealthTarget(target: HealthPlace): void {
  if (target.kind === 'agent') openAgentPlace(target.agentId, target.section);
  else if (target.kind === 'performance') openUserMenu('performance');
  else if (target.kind === 'automations') window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'automations' } }));
  else openSystemPlace(target.section);
}
