/**
 * Signing in and out, under your card. Where no account service exists and
 * nobody is linked there is nothing to say: the free plan is the product.
 *
 * Two steps, an address and then the code that arrives there: the service sends
 * it whether or not it knew the address, so signing in and signing up are one
 * gesture. The address stays in sight on the second step.
 */
import '../../../lib/i18n-user-menu-words';
import '../../../lib/i18n-settings-words';
import { mostraSezione as accountsExist } from '../../Settings/accountState';
import type { AccountLink } from '../../../hooks/useAccountLink';
import { useConfirm } from '../../../hooks/useConfirm';
import { useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { GroupNote } from '../GroupNote';

const FIELD = 'min-w-0 flex-1 basis-52';

export function AccountAccess({ link }: { link: AccountLink }) {
  const tr = useT();
  const ask = useConfirm();
  const { state, step, email, code, error, busy, setEmail, setCode, askCode, verify, back, unlink } = link;
  if (!accountsExist(state)) return null;
  const signOut = async () => {
    if (await ask({ title: tr('account.unlink'), body: tr('account.unlinkConfirm'), irreversible: false })) await unlink();
  };
  const onCode = step.phase === 'code';
  return (
    <>
      {state?.linked ? (
        <PreferenceRow label={tr('settingsPeople.signOut')} hint={tr('settingsPeople.signOutHint')}>
          <Button variant="outline" className="coarse:h-11" testId="account-signout" onClick={busy ? false : () => { void signOut(); }}>{tr('account.unlink')}</Button>
        </PreferenceRow>
      ) : (
        <div data-testid="account-signin" className="flex flex-col gap-2 px-3.5 py-3 coarse:[&_input]:h-11 coarse:[&_input]:text-title">
          <div>
            <p className="text-prose leading-5 text-app-text">{tr('settingsPeople.signIn')}</p>
            <p className="text-compact leading-4.5 text-app-text-secondary">{onCode ? tr('account.codeSent', { email: step.email }) : tr('settingsPeople.signInHint')}</p>
          </div>
          {onCode ? (
            <div className="flex flex-wrap items-center gap-2">
              <TextField
                key="code" value={code} onChange={setCode} onEnter={() => { void verify(); }} autoFocus verbatim digits mono
                ariaLabel={tr('account.codeLabel')} placeholder={tr('account.codePlaceholder')} testId="account-code" className={FIELD}
              />
              <Button variant="primary" className="coarse:h-11" testId="account-verify" onClick={busy || !code.trim() ? false : () => { void verify(); }}>{tr('account.confirm')}</Button>
              <Button variant="ghost" className="coarse:h-11" onClick={back}>{tr('account.cancel')}</Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <TextField
                key="email" type="email" value={email} onChange={setEmail} onEnter={() => { void askCode(); }}
                ariaLabel={tr('account.emailLabel')} placeholder={tr('account.emailPlaceholder')} testId="account-email" className={FIELD}
              />
              <Button variant="primary" className="coarse:h-11" testId="account-send-code" onClick={busy || !email.trim() ? false : () => { void askCode(); }}>{tr('settingsPeople.signInButton')}</Button>
            </div>
          )}
        </div>
      )}
      {/* Outside the two states above: a refused sign-out leaves you signed in. */}
      {error && <p role="alert" data-testid="account-error" className={`px-3.5 py-2.5 text-compact ${DANGER_TEXT}`}>{tr(error)}</p>}
      {state?.linked && !state.configured && <GroupNote testId="account-offline">{tr('account.offline')}</GroupNote>}
    </>
  );
}
