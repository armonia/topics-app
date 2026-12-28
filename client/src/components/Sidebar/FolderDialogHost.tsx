/** Name, colour and icon of a folder, new or existing. */
import { useRef, useState } from 'react';
import { Dialog, DialogButton } from '../Shared/Dialog';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { TextField } from '../../ui/primitives/Field';
import { ColorSwatches } from '../Shared/ColorSwatches';
import { FOLDER_COLORS, openFolderDialog, useFolderDialog, type FolderDialogRequest } from '../../lib/folderDialog';

export function FolderDialogHost() {
  const request = useFolderDialog();
  return request ? <FolderForm key={request.title + request.name} request={request} /> : null;
}

function FolderForm({ request }: { request: FolderDialogRequest }) {
  const tr = useT();
  const [name, setName] = useState(request.name);
  const [color, setColor] = useState(request.color);
  const [icon, setIcon] = useState(request.icon ?? '');
  const nameRef = useRef<HTMLInputElement>(null);
  const close = () => openFolderDialog(null);
  const save = () => {
    if (!name.trim()) return;
    close();
    request.submit({ name: name.trim(), color, icon: icon.trim() || null });
  };
  // A finger gets the 44px field.
  const size = useMobile().isTouch ? 'lg' : 'md';

  return (
    <Dialog
      title={request.title}
      onClose={close}
      width="ask"
      testId="folder-dialog"
      initialFocusRef={nameRef}
      footer={(
        <>
          <DialogButton onClick={close}>{tr('common.cancel')}</DialogButton>
          <DialogButton tone="primary" disabled={!name.trim()} onClick={save} data-testid="folder-dialog-save">{tr('common.save')}</DialogButton>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <TextField value={icon} onChange={(v) => setIcon(v.slice(0, 16))} onEnter={save} size={size} ariaLabel={tr('folders.icon')} placeholder={tr('folders.icon')} testId="folder-dialog-icon" className="w-20 shrink-0" verbatim />
          <TextField inputRef={nameRef} value={name} onChange={(v) => setName(v.slice(0, 200))} onEnter={save} size={size} ariaLabel={tr('folders.name')} placeholder={tr('folders.name')} testId="folder-dialog-name" className="min-w-0 flex-1" verbatim />
        </div>
        <ColorSwatches colors={FOLDER_COLORS} value={color} onChange={setColor} label={tr('folders.color')} noneLabel={tr('folders.noColor')} />
      </div>
    </Dialog>
  );
}
