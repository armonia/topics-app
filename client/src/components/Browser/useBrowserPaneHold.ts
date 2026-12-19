import { useLoginInProgress, type PageQuery } from '../../hooks/useLoginInProgress';
import { usePaneHold } from '../../state/pane/residency/holds';

/**
 * Holds the native browser pane that hosts us against the browser-pane cap
 * (card 7a61541d) while unmounting it would lose work:
 *
 *  - an agent is driving it: unmounting takes away the server's executor of
 *    its operations (`server/browser-native-delegate.ts`);
 *  - it is hidden with a login typed halfway: a reload restores the cookies and
 *    a saved login, not a form in progress (`lib/shell/pendingLogin.ts`).
 *
 * One hook for both reasons so that the condition the panel feeds to
 * `usePaneHold` is the one under test (`useBrowserPaneHold.test.tsx`).
 * Returns whether the pane is held.
 */
export function useBrowserPaneHold(
  contextId: string,
  state: { agentActive: boolean; ready: boolean; isVisible: boolean },
  evaluate?: PageQuery,
): boolean {
  const loginInProgress = useLoginInProgress(contextId, state.ready, state.isVisible, evaluate);
  const held = state.agentActive || loginInProgress;
  usePaneHold(held);
  return held;
}
