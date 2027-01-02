import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/shell/net';

/** A server that does not answer must not hold the panel: past this the answer goes with no approval. */
const ASK_MS = 5000;

async function deviceSigns(): Promise<boolean> {
  try {
    // Loaded only for an option that approves a command: no other question needs the signing code.
    const { deviceCanSign } = await import('../../lib/shell/passkey');
    return await Promise.race([deviceCanSign(apiFetch), new Promise<boolean>((done) => setTimeout(() => done(false), ASK_MS))]);
  } catch {
    return false;
  }
}

/** Can this device sign the approval of a command (AGENT-PERMIT-01)? `undefined` until it is known: nothing is sent before. */
export function useSignature(asks: boolean): boolean | undefined {
  const [signs, setSigns] = useState<boolean>();
  useEffect(() => {
    if (!asks) return;
    let live = true;
    void deviceSigns().then((yes) => { if (live) setSigns(yes); });
    return () => { live = false; };
  }, [asks]);
  return asks ? signs : true;
}

/** The message of a rejected submit: `{ status, message }` on HTTP errors, but anything can be thrown. */
export function errorMessage(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return undefined;
}
