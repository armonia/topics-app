/**
 * THE TIME ZONE every time of day is written in, one row of the Appearance level.
 *
 * The first choice is «the device's» and it stores NULL: the server then reads
 * the zone of the machine on every use, so a laptop that crosses a border is
 * followed the same day. Any other choice is a fixed IANA name that stays put.
 * The truth is the `app_settings.time_zone` row, not localStorage: the agents'
 * clock line and the «until HH:MM» of night mode are written by the server.
 */
import { useEffect, useMemo, useState } from 'react';
import { useT } from '@/hooks/useT';
import { appSettingsApi } from '../../lib/apiSystem';
import { fallbackTimeZone } from '../../../../shared/schedule';
import { Select, type SelectOption } from '../Shared/Select';
import { usePageRows } from '../Shared/rowLook';
import { PreferenceRow } from './PreferenceRow';

/** Stands for «NULL, the device's own zone». Not a zone name, so it cannot clash with one. */
const DEVICE = 'device';

/** Every zone name the browser knows; empty where the runtime cannot list them. */
function knownZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return [];
  }
}

export function TimeZoneRow() {
  const tr = useT();
  // undefined = not read yet; null = the device's zone.
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let live = true;
    appSettingsApi.get().then((s) => { if (live) setChosen(s.timeZone ?? null); }).catch(() => { /* the row stays disabled: nothing to show */ });
    return () => { live = false; };
  }, []);

  // On the page the zone is in the line under the name: in the select it would be cut on a phone.
  const page = usePageRows() !== null;
  const options = useMemo<ReadonlyArray<SelectOption<string>>>(() => {
    const zones = knownZones();
    // A stored name the list omits (UTC, a legacy alias) must still be shown as chosen.
    if (chosen && !zones.includes(chosen)) zones.unshift(chosen);
    return [
      { value: DEVICE, label: page ? tr('settingsPage.timeZone.device') : tr('appearance.timeZone.device', { zone: fallbackTimeZone() }) },
      ...zones.map((zone) => ({ value: zone, label: zone })),
    ];
  }, [chosen, page, tr]);

  const handle = (next: string) => {
    const before = chosen;
    const value = next === DEVICE ? null : next;
    setChosen(value);
    appSettingsApi.update({ timeZone: value }).catch(() => setChosen(before));
  };

  return (
    <PreferenceRow setting="timeZone" label={tr('appearance.timeZone')} hint={page ? `${fallbackTimeZone()}. ${tr('appearance.timeZone.hint')}` : tr('appearance.timeZone.hint')}>
      <Select<string>
        value={chosen ?? DEVICE}
        onChange={handle}
        ariaLabel={tr('appearance.timeZone.aria')}
        testId="settings-time-zone"
        className="w-53 coarse:w-62"
        disabled={chosen === undefined}
        options={options}
      />
    </PreferenceRow>
  );
}
