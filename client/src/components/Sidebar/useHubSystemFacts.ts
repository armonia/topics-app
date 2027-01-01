/**
 * The figures the hub's doors of the System say: the weight of the agents'
 * context, how many features are behind, whether the computer is struggling.
 * The rows of the menu and the Settings page read them here.
 */
import { addCatalogue } from '../../lib/i18n';
import HUB_CONTEXT_IT from '../../lib/i18n-hub-context-it';
import HUB_CONTEXT_EN from '../../lib/i18n-hub-context-en';
import { contextView } from '../../lib/hubContext';
import { macStrain } from '../../lib/hubSystem';
import { HUB_CONTEXT_DOC, HUB_FEATURES_DOC, useHubDoc } from '../../state/hubDocs';
import { useHubLive } from '../../state/hubLive';

addCatalogue('it', HUB_CONTEXT_IT);
addCatalogue('en', HUB_CONTEXT_EN);

/** The map changes once a day: reopening System within ten minutes reads nothing. */
const FEATURES_MAX_AGE_MS = 10 * 60_000;

/** How many features Jarvis is behind on, straight from the map's totals. */
function behindOf(data: unknown): number | null {
  const totals = typeof data === 'object' && data !== null ? (data as { totals?: { behind?: unknown } }).totals : undefined;
  return typeof totals?.behind === 'number' ? totals.behind : null;
}

/** The figure each of these doors says about what is behind it; the Settings page draws the same ones. */
export function useHubSystemFacts(enabled: boolean) {
  const context = useHubDoc(HUB_CONTEXT_DOC, enabled, 60_000);
  const features = useHubDoc(HUB_FEATURES_DOC, enabled, FEATURES_MAX_AGE_MS);
  const mac = useHubLive().mac;
  return {
    base: contextView(context.data)?.claudeCode ?? null,
    behind: behindOf(features.data),
    // Who does not open Processes still hears that the Mac is struggling.
    strain: macStrain(mac?.data),
    macRead: mac?.data !== undefined && mac.data !== null && !mac.error,
  };
}
