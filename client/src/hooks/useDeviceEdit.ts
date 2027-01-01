/**
 * THE GESTURES ON A DEVICE, the same in the user menu and on the Settings page:
 * the refusal the server gave, and the three states of one row (read, renamed,
 * asked to confirm).
 */
import { useCallback, useEffect, useState } from 'react';
import { renameDevice, revokeDevice } from '@/lib/devicesApi';
import type { PairedDevice } from '@/lib/devicesRead';
import { useT } from './useT';

export type RunDeviceGesture = (gesture: Promise<string | null>) => Promise<boolean>;

/** One gesture, then the list again, and the refusal (if any) stays shown. */
export function useDeviceGestures(reread: () => unknown): { refusal: string | null; run: RunDeviceGesture } {
  const tr = useT();
  const [refusal, setRefusal] = useState<string | null>(null);
  const run = useCallback(async (gesture: Promise<string | null>): Promise<boolean> => {
    const refused = await gesture;
    setRefusal(refused === null ? null : tr(refused));
    void reread();
    return refused === null;
  }, [reread, tr]);
  return { refusal, run };
}

export function useDeviceEdit(d: PairedDevice, run: RunDeviceGesture) {
  const [mode, setMode] = useState<'read' | 'rename' | 'confirm'>('read');
  const [name, setName] = useState(d.name);
  const [busy, setBusy] = useState(false);

  // ESCAPE CANCELS THE EDIT, IT DOES NOT CLOSE WHAT IS AROUND IT. A menu listens
  // for Escape on the document in the capture phase, so a field's own handler
  // would run too late: this listener sits on the window, which the capture
  // phase reaches first.
  useEffect(() => {
    if (mode === 'read') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setMode('read');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [mode]);

  const startRename = () => { setName(d.name); setMode('rename'); };

  const save = async () => {
    const next = name.trim();
    if (!next || next === d.name) { setMode('read'); return; }
    setBusy(true);
    // The field keeps what was typed when the server says no.
    const ok = await run(renameDevice(d.id, next));
    setBusy(false);
    if (ok) setMode('read');
  };

  const revoke = async () => {
    setBusy(true);
    await run(revokeDevice(d.id));
    setBusy(false);
    setMode('read');
  };

  return { mode, setMode, name, setName, busy, startRename, save, revoke };
}
