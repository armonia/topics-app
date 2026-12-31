/**
 * THE AGENTS' TOOL INVENTORY and its gestures (park, mount, sign in, add or
 * remove a source), for the System list and the Settings page.
 */
import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useState } from 'react';
import { agentToolsApi, mcpApi, type AgentToolsInventory } from '../../lib/api';
import { openExternalOnce } from '../../lib/openExternal';

const SIGN_IN_POLL_MS = 2000;
const SIGN_IN_WAIT_MS = 120_000;

type Mcp = AgentToolsInventory['mcp'][number];

export function useAgentTools() {
  const [inv, setInv] = useState<AgentToolsInventory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await agentToolsApi.inventory(signal);
      if (!signal?.aborted) { setInv(next); setError(null); }
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(null); }
  };

  // Names waiting for the browser sign-in to finish: the server mounts them
  // only at the OAuth callback, so the page keeps asking until it happens.
  const [waiting, setWaiting] = useState<string[]>([]);
  useEffect(() => {
    if (waiting.length === 0) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > SIGN_IN_WAIT_MS) { setWaiting([]); return; }
      void load();
    }, SIGN_IN_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting.length, load]);
  useEffect(() => {
    if (!inv || waiting.length === 0) return;
    const still = waiting.filter((n) => inv.mcp.find((m) => m.name === n)?.state === 'needs-auth');
    if (still.length !== waiting.length) setWaiting(still);
  }, [inv, waiting]);

  const authorize = (m: Mcp) => run(m.name, async () => {
    const { authorizeUrl } = await mcpApi.startOauth(m.name);
    openExternalOnce(authorizeUrl);
    setWaiting((w) => (w.includes(m.name) ? w : [...w, m.name]));
  });

  const removeSource = (kind: 'mcp' | 'skills', label: string) => {
    if (!inv) return;
    const rest = inv.sources.filter((s) => s.kind === kind && s.extra && s.label !== label).map((s) => s.label);
    void run(`remove-${kind}`, () => agentToolsApi.configure(kind === 'mcp' ? { extraMcpFiles: rest } : { extraSkillDirs: rest }));
  };

  const addSource = (kind: 'mcp' | 'skills', typed: string, added: () => void) => {
    const value = typed.trim();
    if (!value || !inv) return Promise.resolve();
    const current = inv.sources.filter((s) => s.kind === kind && s.extra).map((s) => s.label);
    return run(`add-${kind}`, async () => {
      await agentToolsApi.configure(kind === 'mcp' ? { extraMcpFiles: [...current, value] } : { extraSkillDirs: [...current, value] });
      added();
    });
  };

  const configure = agentToolsApi.configure;

  return { inv, error, busy, load, run, configure, authorize, addSource, removeSource };
}
