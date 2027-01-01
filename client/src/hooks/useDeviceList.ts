/**
 * THE PAIRED DEVICES, read for whoever lists them (the user menu and the
 * Settings page).
 *
 * THEY ARE READ AFTER THE FIRST PAINT and again when a pairing resolves or a
 * device is revoked elsewhere: nobody needs the count in the first frame, and a
 * synchronous state write on mount is what `set-state-in-effect` flags.
 */
import { useCallback, useEffect, useState } from 'react';
import { readDevices as fetchDevices, type DevicesSnapshot } from '@/lib/devicesRead';

export function useDeviceList() {
  const [devices, setDevices] = useState<DevicesSnapshot | null>(null);
  const [devicesFailed, setDevicesFailed] = useState(false);

  const readDevices = useCallback(() => {
    return fetchDevices().then((snapshot) => {
      // Transient failure: keep the last list rather than lie about one, and
      // say that the read failed, so an empty list is never silent.
      setDevicesFailed(snapshot === null);
      if (snapshot) setDevices(snapshot);
    });
  }, []);

  useEffect(() => {
    const first = setTimeout(() => { void readDevices(); }, 0);
    const again = () => { void readDevices(); };
    window.addEventListener('topics:auth-pair-resolved', again);
    window.addEventListener('topics:auth-device-revoked', again);
    return () => {
      clearTimeout(first);
      window.removeEventListener('topics:auth-pair-resolved', again);
      window.removeEventListener('topics:auth-device-revoked', again);
    };
  }, [readDevices]);

  return { devices, devicesFailed, readDevices };
}
