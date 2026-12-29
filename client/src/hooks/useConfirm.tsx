import { useState, useCallback, type ReactNode } from 'react';
import { ConfirmDialog } from '../components/Shared/ConfirmDialog';
import { ConfirmContext, type ConfirmFn, type ConfirmOptions } from './confirmContext';

// eslint-disable-next-line react-refresh/only-export-components -- the callers' door stays here: the hook itself draws nothing
export { useConfirm, type ConfirmFn, type ConfirmOptions } from './confirmContext';

interface Pending {
  opts: ConfirmOptions;
  resolve: (value: boolean) => void;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    return new Promise<boolean>((resolve) => setPending({ opts, resolve }));
  }, []);

  const settle = useCallback((value: boolean) => {
    setPending((p) => {
      p?.resolve(value);
      return null;
    });
  }, []);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {pending && (
        <ConfirmDialog
          title={pending.opts.title}
          confirmLabel={pending.opts.confirmLabel}
          cancelLabel={pending.opts.cancelLabel}
          tone={pending.opts.tone}
          irreversible={pending.opts.irreversible}
          insidePopover={pending.opts.insidePopover}
          onConfirm={() => settle(true)}
          onCancel={() => settle(false)}
        >
          {pending.opts.body}
        </ConfirmDialog>
      )}
    </ConfirmContext.Provider>
  );
}
