/**
 * The terminal agents this machine can start, the last one used first
 * (NEWTAB-ARC-01). Kept on the device, so the empty page draws its «Agent» box
 * in the first frame instead of moving when the server answers.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { TERMINAL_AGENT_TYPES, type TerminalAgentType } from '../../../shared/terminal-session-types';
import { systemApi } from '../lib/apiSystem';
import { lastTerminalAgent } from '../lib/terminalAgents';

const KEY = 'topics:installed-agents:v1';
const AGENTS = TERMINAL_AGENT_TYPES.filter((a) => a !== 'shell');

let installed: readonly TerminalAgentType[] = read();
let asked = false;
const listeners = new Set<() => void>();

function read(): readonly TerminalAgentType[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(kept) ? AGENTS.filter((a) => kept.includes(a)) : [];
  } catch { return []; }
}

async function load(): Promise<void> {
  if (asked) return;
  asked = true;
  try {
    const { agents } = await systemApi.agents();
    const now = AGENTS.filter((a) => agents.some((p) => p.id === a && p.installed));
    if (now.join() === installed.join()) return;
    installed = now;
    try { localStorage.setItem(KEY, JSON.stringify(now)); } catch { /* storage denied: asked again next time */ }
    for (const l of listeners) l();
  } catch { asked = false; }
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => installed;

export function useInstalledAgents(): readonly TerminalAgentType[] {
  const agents = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => { void load(); }, []);
  return useMemo(() => {
    const last = lastTerminalAgent();
    return last && agents.includes(last) ? [last, ...agents.filter((a) => a !== last)] : agents;
  }, [agents]);
}
