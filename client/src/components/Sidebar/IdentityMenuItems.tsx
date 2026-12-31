/**
 * THE PIECES OF THE USER MENU ABOUT YOU: the account at its top, the devices,
 * and the two rows of help. `UserMenuBody` stacks them, and the help rows are
 * also in the Settings page: a row exists once whichever host shows it.
 */
import '../../lib/i18n-first-run-words';
import '../../lib/i18n-settings-words';
import { Compass, LifeBuoy } from 'lucide-react';
import { AccountPanel } from './AccountPanel';
import { DevicesLevel } from './DevicesLevel';
import { SEGNALE_ATTESA } from './chromeSignals';
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';
import type { UserMenuLevel } from '@/lib/openUserMenu';
import { apriProfilo } from '@/state/profileTarget';
import { useT } from '@/hooks/useT';
import { openFirstRun } from '@/lib/openFirstRun';
import { openExternalOnce } from '@/lib/openExternal';
import { DISCORD_SUPPORT_INVITE_URL } from '@/lib/externalLinks';
import { menuRowClass } from './menuRow';

const ROW = menuRowClass(false);

export interface IdentityMenuPieceProps {
  data: IdentityMenuData;
  onClose: () => void;
  /** A level asked for by `openUserMenu`, open from the first render. */
  openLevel?: UserMenuLevel | null;
}

/** Who you are: the account block. */
export function AccountHeader({ data, onClose }: Pick<IdentityMenuPieceProps, 'data' | 'onClose'>) {
  // THE HEADER SHIPS WITH THE MENU. It was a lazy chunk of its own behind a
  // null fallback, and `React.lazy` suspends on the first mount even with the
  // chunk cached: the menu committed one row short and the header landed a
  // frame later, sliding every row down under a pointer already on its way to
  // one of them (CI, 20/11: the row above System opened instead of System).
  // This module is itself the menu's chunk, so a static import costs the entry
  // nothing.
  const tr = useT();
  // Somebody waiting for an answer is what the profile has to say from here,
  // and then the row opens where it is answered.
  const waiting = data.friends.incoming.length;
  return (
    <AccountPanel
      who={data.who}
      onOpenProfile={() => { onClose(); apriProfilo(waiting > 0 ? 'followers' : 'profile'); }}
      tail={waiting > 0 && (
        <span data-testid="account-requests" title={tr('statusBar.friends.pending', { n: waiting })} className={`flex-shrink-0 text-compact tabular-nums ${SEGNALE_ATTESA}`}>
          {tr('statusBar.friends.pendingCount', { n: waiting })}
        </span>
      )}
    />
  );
}

/** The first-run setup, again. */
export function FirstRunRow({ onClose }: Pick<IdentityMenuPieceProps, 'onClose'>) {
  const tr = useT();
  // The menu's own row: a hand-sized row under a finger, 40px was below the
  // 44px target. With an icon, so its label starts on the column of the others.
  return (
    <button type="button" data-testid="open-first-run-settings" onClick={() => { onClose(); openFirstRun(); }} className={ROW}>
      <Compass size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('firstRun.reopen')}</span>
    </button>
  );
}

/** The machines: the devices, with the nodes inside. */
export function MachineRows({ data, openLevel = null }: Pick<IdentityMenuPieceProps, 'data' | 'openLevel'>) {
  return (
    <DevicesLevel
      devices={data.devices}
      failed={data.devicesFailed}
      onReadDevices={data.readDevices}
      defaultOpen={openLevel === 'devices' || openLevel === 'nodes'}
      machinesOpen={openLevel === 'nodes'}
    />
  );
}

/** Help from people: the support community. */
export function SupportRow({ onClose }: Pick<IdentityMenuPieceProps, 'onClose'>) {
  const tr = useT();
  return (
    <button
      type="button"
      data-testid="menu-support"
      onClick={() => { onClose(); openExternalOnce(DISCORD_SUPPORT_INVITE_URL); }}
      className={ROW}
    >
      <LifeBuoy size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('profile.support')}</span>
    </button>
  );
}
