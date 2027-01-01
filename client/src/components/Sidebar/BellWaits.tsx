/** What the agents wait for by themselves (a mail, a file, a job on this computer): under «Other», because it asks the person nothing. */
import { useLocalWaits } from '../../state/localWaits';
import { useMailWaits } from '../../state/mailWaits';
import { LocalWaitsList } from '../LocalWaits/LocalWaitsList';
import { MailWaitsList } from '../MailWaits/MailWaitsList';

// eslint-disable-next-line react-refresh/only-export-components -- the count and the lists are one read
export function useAgentWaitsCount(): number {
  return useMailWaits().waits.length + useLocalWaits().waits.length;
}

export function AgentWaits() {
  return (
    <>
      <MailWaitsList />
      <LocalWaitsList />
    </>
  );
}
