/**
 * The reads of the live terminals, shared by the menu branch and the Settings
 * page. Nothing is polled unless `active`: an idle client must not receive bytes
 * for something it is not looking at.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { fetchLiveTerminals, fetchLiveTerminalScreen, sendToLiveTerminal, type LiveTerminal } from '../../lib/liveTerminals';

const LIST_REFRESH_MS = 3000;
const SCREEN_REFRESH_MS = 1500;

export function openTopicsTerminal(t: LiveTerminal): void {
  window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: t.sessionId, name: t.title } }));
}

export function useLiveTerminalList(active = true) {
  const [rows, setRows] = useState<LiveTerminal[] | null>(null);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  const load = useCallback(
    () => fetchLiveTerminals()
      .then((r) => { if (alive.current) { setRows(r); setFailed(false); } })
      .catch(() => { if (alive.current) setFailed(true); }),
    [],
  );

  useEffect(() => {
    alive.current = true;
    if (!active) return;
    void load();
    const timer = setInterval(() => { void load(); }, LIST_REFRESH_MS);
    return () => { alive.current = false; clearInterval(timer); };
  }, [active, load]);

  return { rows, failed, reread: load };
}

/** One terminal's screen and the field that writes into it. */
export function useTerminalScreen(id: string, active = true) {
  const tr = useT();
  const [screen, setScreen] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);

  const load = useCallback(() => {
    fetchLiveTerminalScreen(id)
      .then((s) => { if (s === null) setGone(true); else { setGone(false); setScreen(s); } })
      .catch(() => { /* next round retries */ });
  }, [id]);

  useEffect(() => {
    if (!active) return;
    load();
    const timer = setInterval(load, SCREEN_REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  // The screen reads from the bottom, where the prompt lives.
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [screen]);

  /** Sends `value` followed by Enter; an empty value is a bare Enter. */
  const send = async (value: string) => {
    setSending(true);
    setError(null);
    try {
      const ok = await sendToLiveTerminal(id, value, true);
      if (!ok) setError(tr('liveTerminals.sendFailed'));
      else { setText(''); setTimeout(load, 300); }
    } catch {
      setError(tr('liveTerminals.sendFailed'));
    } finally {
      setSending(false);
    }
  };

  return { screen, gone, text, setText, sending, error, preRef, send };
}
