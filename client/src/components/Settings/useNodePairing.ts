/**
 * WHAT THE MACHINES WRITE: pairing a node, its seats and a hosting provider's
 * token, for the user menu and the Settings page.
 */
import '../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { reloadMachines } from '../../state/machinesStore';
import { isCloudNode } from '../../state/machineHealthStore';

/** The server's own bounds (PATCH /api/machines/:id): the cloud takes more than a computer. */
export const slotsMax = (m: Parameters<typeof isCloudNode>[0]) => (isCloudNode(m) ? 32 : 8);

export async function saveNodeSlots(id: string, value: string, max: number): Promise<void> {
  // An empty field is «no limit», never 0 (which pauses the machine).
  const slots = value.trim() === '' ? null : Number(value);
  if (slots !== null && (!Number.isInteger(slots) || slots < 0 || slots > max)) { reloadMachines(); return; }
  await apiFetch(`/api/machines/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slots }),
    credentials: 'same-origin',
  });
  reloadMachines();
}

/** `null` removes it. The token goes to the server's 0600 file and never comes back. */
export async function sendProviderToken(id: string, token: string | null): Promise<boolean> {
  const res = await apiFetch(`/api/machines/providers/${encodeURIComponent(id)}/token`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'same-origin',
  });
  return res.ok;
}

/**
 * WHERE THE PAIRING IS, in three states and no more: type the address, read the
 * code out loud on the other machine, wait for its verdict.
 */
type PairPhase = 'address' | 'code' | 'outcome';

/** Slow on purpose: the human on the other machine has to read a code and press
 *  a button, and a poll per second buys nothing but requests. */
const PAIR_POLL_MS = 1500;

/**
 * The declared reason a pairing failed, as a sentence.
 *
 * THREE OF THESE SEND A PERSON TO A DIFFERENT MACHINE, which is why one
 * "unreachable" for all of them is the defect MACHINE-02 names: a refused host
 * is fixed on the NODE, an untrusted certificate is fixed HERE, and "nothing
 * answered" is neither of the two.
 */
function pairErrorKey(reason: string | undefined): string {
  switch (reason) {
    case 'host_not_allowed': return 'settings.machines.pair.error.hostNotAllowed';
    case 'tls_untrusted': return 'settings.machines.pair.error.tlsUntrusted';
    case 'unreachable': return 'settings.machines.pair.error.unreachable';
    case 'unauthorized': return 'settings.machines.pair.error.unauthorized';
    case 'server_error': return 'settings.machines.pair.error.serverError';
    case 'bad_address': return 'settings.machines.pair.error.badAddress';
    default: return 'settings.machines.pair.error.generic';
  }
}

export function useNodePairing() {
  const t = useT();
  // The node pairing (MACHINE-02), in its three states.
  const [pairPhase, setPairPhase] = useState<PairPhase>('address');
  const [nodeAddress, setNodeAddress] = useState('');
  const [pairing, setPairing] = useState<{ id: string; code: string } | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairOutcome, setPairOutcome] = useState<{ state: 'approved' | 'denied' | 'expired'; name?: string } | null>(null);
  const [pairBusy, setPairBusy] = useState(false);

  const startPairing = async () => {
    const baseUrl = nodeAddress.trim();
    if (!baseUrl || pairBusy) return;
    setPairBusy(true);
    setPairError(null);
    try {
      const r = await apiFetch('/api/machines/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl }),
      });
      // `code` means two different things on the two branches: the six
      // characters to read out loud when it worked, the declared reason when it
      // did not. `r.ok` is what tells them apart, never the field's presence.
      const body = await r.json().catch(() => null) as { pairingId?: string; code?: string; error?: string } | null;
      if (!r.ok) {
        setPairError(t(pairErrorKey(body?.code ?? (r.status === 400 ? 'bad_address' : undefined))));
        return;
      }
      if (!body?.pairingId || !body.code) { setPairError(t(pairErrorKey(undefined))); return; }
      setPairing({ id: body.pairingId, code: body.code });
      setPairPhase('code');
    } catch {
      // No answer from OUR server: not the node refusing anything, so it does
      // not get one of the node's three sentences.
      setPairError(t(pairErrorKey(undefined)));
    } finally {
      setPairBusy(false);
    }
  };

  // The wait for the other machine. One poll in flight at a time (a timer
  // chained after each answer, not an interval): on a node that answers slowly
  // an interval stacks requests that all decide the same thing.
  useEffect(() => {
    if (pairPhase !== 'code' || !pairing) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const r = await apiFetch(`/api/machines/pair/${encodeURIComponent(pairing.id)}`, { credentials: 'same-origin' });
        const body = await r.json().catch(() => null) as {
          state?: string; machine?: { name?: string }; code?: string;
        } | null;
        if (stopped) return;
        if (!r.ok) {
          setPairError(t(pairErrorKey(body?.code)));
          setPairPhase('address');
          return;
        }
        if (body?.state === 'approved') {
          setPairOutcome({ state: 'approved', name: body.machine?.name });
          setPairPhase('outcome');
          // The row also arrives as a `machine:upserted` frame, but a client
          // whose socket is down would never see the node it just paired.
          reloadMachines();
          return;
        }
        if (body?.state === 'denied' || body?.state === 'expired') {
          setPairOutcome({ state: body.state });
          setPairPhase('outcome');
          return;
        }
      } catch {
        // A poll that did not answer is not a verdict: the next one decides.
      }
      if (!stopped) timer = setTimeout(() => { void tick(); }, PAIR_POLL_MS);
    };
    timer = setTimeout(() => { void tick(); }, PAIR_POLL_MS);
    return () => { stopped = true; clearTimeout(timer); };
  }, [pairPhase, pairing, t]);

  const restartPairing = () => {
    setPairPhase('address');
    setPairing(null);
    setPairOutcome(null);
    setPairError(null);
  };

  return {
    phase: pairPhase, address: nodeAddress, setAddress: setNodeAddress, pairing, error: pairError,
    outcome: pairOutcome, busy: pairBusy, start: startPairing, restart: restartPairing,
  };
}
