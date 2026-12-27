/**
 * «Reset disponibili: N» on an account's card (HUBBR-23). At zero the row says
 * it in grey with no button. «Usa un reset» asks first: a spent reset does not
 * come back. After a use, or when its outcome is unknown, the button stays off
 * until the hub's number moves, so an old reading cannot spend a second one.
 */
import { useState } from 'react';
import { useConfirm } from '../../hooks/useConfirm';
import { useLocale, useT } from '../../hooks/useT';
import { spendReset, type AccountResets, type ResetOutcome } from '../../lib/accountResets';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';

export function ResetCredits({ entry, name, reread }: { entry: AccountResets; name: string; reread: () => Promise<void> }) {
  const tr = useT();
  const locale = useLocale();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ outcome: ResetOutcome; at: number } | null>(null);
  const { available, expiresAt } = entry;
  const date = expiresAt === null ? null : new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'it-IT', { day: '2-digit', month: '2-digit' }).format(expiresAt);

  const code = last && !last.outcome.ok ? last.outcome.code : null;
  const held = last !== null && last.at === available && (last.outcome.ok || code === 'unknown');

  const askAndUse = async () => {
    const yes = await confirm({ title: tr('accounts.resets.ask.title', { name }), body: tr('accounts.resets.ask.body', { n: available }), confirmLabel: tr('accounts.resets.use') });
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
