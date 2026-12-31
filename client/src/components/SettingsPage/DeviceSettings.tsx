/** «Devices»: this one, the others that see your chats, the computers that work for you, the logins they need. */
import { useEffect, useRef } from 'react';
import { useDeviceList } from '../../hooks/useDeviceList';
import { useOnScreen } from '../../hooks/useOnScreen';
import { addCatalogue } from '../../lib/i18n';
import DEVICES_IT from '../../lib/i18n-settings-devices-it';
import DEVICES_EN from '../../lib/i18n-settings-devices-en';
import { Accesses } from './devices/Accesses';
import { Machines } from './devices/Machines';
import { OtherDevices } from './devices/OtherDevices';
import { ThisDevice } from './devices/ThisDevice';
import { useDeviceGestures } from '../../hooks/useDeviceEdit';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { SettingSpot } from './SettingSpot';

addCatalogue('it', DEVICES_IT);
addCatalogue('en', DEVICES_EN);

export function DeviceSettings() {
  const { devices, devicesFailed, readDevices } = useDeviceList();
  const { refusal, run } = useDeviceGestures(readDevices);
  // A rename elsewhere or a phone connecting sends no event: the list is read
  // again when the page comes back in sight from behind another tab.
  const area = useRef<HTMLDivElement>(null);
  const seen = useOnScreen(area);
  const wasSeen = useRef(true);
  useEffect(() => {
    if (seen && !wasSeen.current) void readDevices();
    wasSeen.current = seen;
  }, [seen, readDevices]);
  return (
    <div ref={area} className="flex flex-col gap-7">
      {refusal && <p data-testid="devices-error" role="alert" className={`text-compact ${DANGER_TEXT}`}>{refusal}</p>}
      <SettingSpot id="thisDevice"><ThisDevice devices={devices} run={run} /></SettingSpot>
      <SettingSpot id="devices"><OtherDevices devices={devices} failed={devicesFailed} reread={readDevices} run={run} /></SettingSpot>
      <SettingSpot id="machines"><Machines /></SettingSpot>
      <SettingSpot id="accesses"><Accesses /></SettingSpot>
    </div>
  );
}
