/**
 * «SEND A TEST» (NOTIF-ROUTE-03): a real notice of the chosen type, on the kind
 * of device picked and only on the person's own, then how it went.
 */
import { useState } from 'react';
import { Laptop, Smartphone } from 'lucide-react';
import type { NoticeDeviceChannel, NoticeType } from '../../../../../shared/notice-routing';
import { useT } from '../../../hooks/useT';
import { ApiError } from '../../../lib/apiBase';
import { noticesApi } from '../../../lib/apiNotices';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { MenuButton } from '../../../ui/primitives/Menu';

const CHANNELS = [['mac', Laptop], ['phone', Smartphone]] as const;

export function SendTest({ type, on }: { type: NoticeType; on: Record<NoticeDeviceChannel, boolean> }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ of: NoticeType; text: string; failed: boolean } | null>(null);
  const send = async (channel: NoticeDeviceChannel) => {
    setBusy(true);
    setSaid(null);
    try {
      const { channels } = await noticesApi.sendTest(type, channel);
      const arrived = channels[channel] === 'delivered';
      // It arrived, but nothing was heard: these are quiet hours.
      const outcome = channel === 'mac' && arrived && channels.sound === 'quiet' ? 'quiet' : channels[channel];
      setSaid({ of: type, text: tr(`settingsPage.test.${channel}.${outcome}`), failed: !arrived });
    } catch (e) {
      setSaid({ of: type, text: tr(e instanceof ApiError && e.status === 429 ? 'settingsPage.test.tooMany' : 'settingsPage.test.failed'), failed: true });
    }
    setBusy(false);
  };
  return (
    <div className="flex min-h-13 flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2">
      <p role="status" data-testid="notice-test-says" className={`min-w-0 flex-1 basis-50 text-compact ${said?.of === type && said.failed ? DANGER_TEXT : 'text-app-text-secondary'}`}>
        {said?.of === type ? said.text : tr('settingsPage.test.hint')}
      </p>
      <span data-testid="notice-test" className="ml-auto flex">
        <MenuButton
          variant="primary" align="right" disabled={busy || (!on.mac && !on.phone)} className="coarse:[&>button]:h-11"
          label={tr(busy ? 'settingsPage.test.sending' : 'settingsPage.test.send')}
          items={CHANNELS.map(([id, icon]) => ({ id, icon, label: tr(`settingsPage.test.to.${id}`), disabled: !on[id], title: on[id] ? undefined : tr('settingsPage.test.off') }))}
          onSelect={(id) => void send(id as NoticeDeviceChannel)}
        />
      </span>
    </div>
  );
}
