/** The «always allow» rules: read them, take one back. */
import { useCallback, useEffect, useState } from 'react';
import { toolGrantsApi, type ToolGrant } from '../../lib/api';

export function useToolGrants() {
  const [grants, setGrants] = useState<ToolGrant[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setGrants(await toolGrantsApi.list());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'non è stato possibile leggere le regole');
      setGrants([]);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function revoke(pattern: string) {
    setBusy(pattern);
    try {
      setGrants(await toolGrantsApi.remove(pattern));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'revoca non riuscita');
    } finally {
      setBusy(null);
    }
  }

  return { grants, busy, error, revoke, reload: load };
}
