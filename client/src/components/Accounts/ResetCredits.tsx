/**
 * The resets row on an account's card (HUBBR-23). At zero the row says it in
 * grey with no button. Using one asks first: a spent reset does not come back. After a use, or when its outcome is unknown, the button stays off
 * until the hub's number moves, so an old reading cannot spend a second one.
 */
import { Timer } from 'lucide-react';
import { useState } from 'react';
import { useConfirm } from '../../hooks/useConfirm';
import { useLocale, useT } from '../../hooks/useT';
import { resetsFor, spendReset, type AccountResets, type ResetOutcome } from '../../lib/accountResets';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';

const dayOf = (ms: number, locale: string) => new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'it-IT', { day: '2-digit', month: '2-digit' }).format(ms);

/** How close a lapsing reset turns the line amber, as for the expiring API credit. */
const SOON_MS = 7 * 86_400_000;

/**
 * The reset that lapses first across all the accounts, on top of the pane, so
 * nobody has to go card by card to find it. Nothing when no date is known.
 */
export function NextResetExpiry({ list, now }: { list: AccountResets[]; now: number }) {
  const tr = useT();
  const locale = useLocale();
  const [first] = list.filter((r) => r.available > 0 && r.expiresAt !== null).sort((a, b) => a.expiresAt! - b.expiresAt!);
  if (!first) return null;
  const soon = first.expiresAt! - now < SOON_MS;
  return (
    <div role="status" data-testid="accounts-next-reset" data-soon={soon} className={`mb-2.5 flex items-start gap-2 rounded border px-2.5 py-1.5 text-compact tabular-nums text-app-text ${soon ? 'border-amber-500/45 bg-amber-500/10' : 'border-app-border bg-app-inset'}`}>
      <Timer size={13} aria-hidden="true" className={`mt-0.5 shrink-0 ${soon ? WARNING_TEXT : 'text-app-text-secondary'}`} />
      <span className="min-w-0 wrap-anywhere">{tr('accounts.resets.next', { name: first.account, date: dayOf(first.expiresAt!, locale), n: first.available })}</span>
    </div>
  );
}

export function ResetCredits({ entry, name, reread }: { entry: AccountResets; name: string; reread: () => Promise<void> }) {
  const tr = useT();
  const locale = useLocale();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ outcome: ResetOutcome; at: number } | null>(null);
  const { available, expiresAt } = entry;
  const date = expiresAt === null ? null : dayOf(expiresAt, locale);

  const code = last && !last.outcome.ok ? last.outcome.code : null;
  const held = last !== null && last.at === available && (last.outcome.ok || code === 'unknown');

  const askAndUse = async () => {
    const yes = await confirm({ title: tr('accounts.resets.ask.title', { name }), body: tr('accounts.resets.ask.body', { n: available }), confirmLabel: tr('accounts.resets.use'), irreversible: true });
    if (!yes) return;
    setBusy(true);
    setLast(null);
    const outcome = await spendReset(entry.provider, entry.account);
    setLast({ outcome, at: available });
    await reread();
    setBusy(false);
  };

  return (
    <div data-testid="account-resets" data-available={available} className="mb-2.25 flex min-h-6.5 flex-wrap items-center gap-x-2 gap-y-1 tabular-nums @max-2xl:min-h-9">
      <span className={`min-w-0 flex-1 ${available > 0 ? 'text-app-text' : 'text-app-text-tertiary'}`}>
        {[tr('accounts.resets.count', { n: available }), date ? tr(available > 1 ? 'accounts.resets.firstEnds' : 'accounts.resets.ends', { date }) : null].filter(Boolean).join(' · ')}
      </span>
      {available > 0 && (
        <Button variant="outline" size="compact" className="@max-2xl:h-9 @max-2xl:px-3 @max-2xl:text-prose" testId="account-resets-use" onClick={busy || held ? false : () => void askAndUse()}>{tr('accounts.resets.use')}</Button>
      )}
      {last && (
        <span role="status" data-testid="account-resets-outcome" data-outcome={last.outcome.ok ? 'used' : code} className={`basis-full leading-snug ${last.outcome.ok ? 'text-app-text-secondary' : code === 'unknown' ? WARNING_TEXT : DANGER_TEXT}`}>
          {tr(`accounts.resets.outcome.${last.outcome.ok ? 'used' : code}`)}
        </span>
      )}
    </div>
  );
}

/** What the hook read about resets, and how to read it again. */
export interface ResetsRead { list: AccountResets[]; at: number; reread: () => Promise<void> }

/** The resets row of one account, found under its label or its name; nothing where the hub says nothing of it. */
export function AccountReset({ resets, provider, name, also = [] }: { resets: ResetsRead; provider: string; name: string; also?: string[] }) {
  const entry = resetsFor(resets.list, provider, name, ...also);
  return entry ? <ResetCredits entry={entry} name={name} reread={resets.reread} /> : null;
}
