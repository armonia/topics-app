/** Name, colour and icon of a folder, new or existing. */
import { useRef, useState } from 'react';
import { Dialog, DialogButton } from '../Shared/Dialog';
import { useT } from '../../hooks/useT';
import { openFolderDialog, useFolderDialog, type FolderDialogRequest } from '../../lib/folderDialog';

const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'];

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
  const field = 'rounded-md border border-app-border bg-transparent px-2.5 py-1.5 text-prose text-app-text coarse:min-h-11';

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
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <div className="flex gap-2">
          <input value={icon} onChange={(e) => setIcon(e.target.value)} maxLength={16} aria-label={tr('folders.icon')} placeholder="📁" data-testid="folder-dialog-icon" className={`${field} w-14 text-center`} />
          <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} aria-label={tr('folders.name')} placeholder={tr('folders.name')} data-testid="folder-dialog-name" className={`${field} min-w-0 flex-1`} />
        </div>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={tr('folders.color')}>
          {[null, ...COLORS].map((c) => (
            <button
              key={c ?? 'none'}
              type="button"
              role="radio"
              aria-checked={color === c}
              aria-label={c ?? tr('folders.noColor')}
              onClick={() => setColor(c)}
              className={`h-6 w-6 coarse:h-9 coarse:w-9 rounded-full border ${color === c ? 'ring-2 ring-primary ring-offset-1' : 'border-app-border'}`}
              style={c ? { backgroundColor: c } : undefined}
            />
          ))}
        </div>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
