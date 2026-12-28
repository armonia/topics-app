/**
 * Quota resets on the cards of «Account e quote» (HUBBR-23): the server's list
 * (`/api/account-resets`, the figures the tray draws too) and the one command
 * that spends a reset.
 */
import type { AccountResets, ResetUseCode } from '../../../shared/account-resets';
import { apiFetch } from './shell/net';

export type { AccountResets, ResetUseCode };

/** The server's list, or null when the answer is not it (hub down): the last one stays. */
export function readResets(raw: unknown): AccountResets[] | null {
  const list = (raw as { accounts?: unknown } | null)?.accounts;
  return Array.isArray(list) ? (list as AccountResets[]) : null;
}

/** The resets of the account a card shows, under any of the names it goes by; null: its plan has none. */
export function resetsFor(list: AccountResets[], provider: string, ...names: string[]): AccountResets | null {
  const want = names.map((n) => n.toLowerCase());
  return list.find((r) => r.provider === provider && want.includes(r.account.toLowerCase())) ?? null;
}

export type ResetOutcome = { ok: true } | { ok: false; code: ResetUseCode | 'person' };

const CODES: readonly string[] = ['unsupported', 'none', 'busy', 'hub-cannot', 'failed', 'unknown'];

export async function spendReset(provider: string, account: string): Promise<ResetOutcome> {
  try {
    const res = await apiFetch('/api/account-resets/use', {
      method: 'POST', personGesture: true,
      headers: { 'content-type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body: JSON.stringify({ provider, account }),
    });
    if (res.ok) return { ok: true };
    const code = String(((await res.json().catch(() => null)) as { code?: unknown } | null)?.code ?? '');
    if (code === 'person_only') return { ok: false, code: 'person' };
    return { ok: false, code: CODES.includes(code) ? (code as ResetUseCode) : 'failed' };
  } catch {
    // The request may have reached the hub: not knowing is not a failure.
    return { ok: false, code: 'unknown' };
  }
}
