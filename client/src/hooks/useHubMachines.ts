/** The hub's machines and their confirmed actions, for the user menu and the Settings page. */
import { useCallback, useEffect, useState } from 'react';
import { readHubMachines, runHubMachineAction, type HubMachine, type HubMachineAction } from '../lib/hubMachines';

/** Reads the hub on mount and after an action. `null` until it answers, or when there is no hub. */
export function useHubMachines() {
  const [machines, setMachines] = useState<HubMachine[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(() => readHubMachines().then(setMachines), []);
  useEffect(() => {
    let alive = true;
    void readHubMachines().then((list) => { if (alive) setMachines(list); });
    return () => { alive = false; };
  }, []);

  const ask = useCallback((key: string) => { setError(null); setConfirming(key); }, []);
  const cancel = useCallback(() => setConfirming(null), []);
  const run = useCallback(async (action: HubMachineAction) => {
    setBusy(true);
    const refused = await runHubMachineAction(action);
    setBusy(false);
    setError(refused);
    setConfirming(null);
    await read();
  }, [read]);

  return { machines, confirming, busy, error, ask, cancel, run };
}
