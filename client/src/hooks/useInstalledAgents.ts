/**
 * The terminal agents this machine can start, the last one used first
 * (NEWTAB-ARC-01). Kept on the device, so the empty page draws its «Agent» box
 * in the first frame instead of moving when the server answers.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { TERMINAL_AGENT_TYPES, type TerminalAgentType } from '../../../shared/terminal-session-types';
import { systemApi } from '../lib/apiSystem';
import { LAST_AGENT_KEY } from '../lib/terminalAgents';

const KEY = 'topics:installed-agents:v1';
const AGENTS = TERMINAL_AGENT_TYPES.filter((a) => a !== 'shell');

/** `null` until this machine has answered once. */
let installed: readonly TerminalAgentType[] | null = read();
let asked = false;
const listeners = new Set<() => void>();

function read(): readonly TerminalAgentType[] | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return Array.isArray(kept) ? AGENTS.filter((a) => kept.includes(a)) : null;
  } catch { return null; }
}

function readLast(): string | null {
  try { return localStorage.getItem(LAST_AGENT_KEY); } catch { return null; }
}

async function load(): Promise<void> {
  if (asked) return;
  asked = true;
  try {
    const { agents } = await systemApi.agents();
    const now = AGENTS.filter((a) => agents.some((p) => p.id === a && p.installed));
    if (now.join() === installed?.join()) return;
    installed = now;
    try { localStorage.setItem(KEY, JSON.stringify(now)); } catch { /* storage denied: asked again next time */ }
    for (const l of listeners) l();
  } catch { asked = false; }
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => installed;

export function useInstalledAgents(): readonly TerminalAgentType[] | null {
  const agents = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => { void load(); }, []);
  return useMemo(() => {
    const last = agents?.find((a) => a === readLast());
    return last && agents ? [last, ...agents.filter((a) => a !== last)] : agents;
  }, [agents]);
}
