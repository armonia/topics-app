/** The two answers a device row turns into: the name as a field, the revoke as a question. */
import '../../../lib/i18n-settings-parts-words';
import { useT } from '../../../hooks/useT';
import type { PairedDevice } from '../../../lib/devicesRead';
import type { useDeviceEdit } from '../../../hooks/useDeviceEdit';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { TOUCH } from '../EntryRow';

export function DeviceEditRow({ device: d, edit }: { device: PairedDevice; edit: ReturnType<typeof useDeviceEdit> }) {
  const tr = useT();
  if (edit.mode === 'confirm') {
    return (
      <div data-testid="device-row" data-connected={d.connected} data-confirming="true" className="flex min-h-13 flex-wrap items-center gap-2 px-3.5 py-2">
        <span className="min-w-0 flex-1 basis-40 break-words text-prose text-app-text">{tr('devices.revokeAsk', { nome: d.name })}</span>
        <Button variant="danger" className={TOUCH} testId="device-revoke-confirm" onClick={edit.busy ? false : () => void edit.revoke()}>{tr('devices.revokeShort')}</Button>
        {/* The safe answer takes the focus as the question appears. */}
        <Button variant="outline" autoFocus className={TOUCH} testId="device-revoke-cancel" onClick={() => edit.setMode('read')}>{tr('devices.cancelLabel')}</Button>
      </div>
    );
  }
  return (
    <div data-testid="device-row" data-connected={d.connected} className="flex min-h-13 flex-wrap items-center gap-2 px-3.5 py-2">
      <TextField
        value={edit.name} onChange={edit.setName} onEnter={() => void edit.save()} autoFocus disabled={edit.busy}
        ariaLabel={tr('devices.newNameFor', { nome: d.name })} testId="device-rename-field"
        className="min-w-0 flex-1 basis-40 coarse:[&_input]:h-11"
      />
      <Button variant="primary" className={TOUCH} testId="device-rename-save" onClick={() => void edit.save()}>{tr('devices.saveName')}</Button>
      <Button variant="outline" className={TOUCH} onClick={() => edit.setMode('read')}>{tr('devices.cancelLabel')}</Button>
    </div>
  );
}
