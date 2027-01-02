/**
 * The question's context and its hook, apart from the provider that draws it:
 * the dialog shell asks through here, and the provider draws a dialog, so in
 * one module the two would import each other.
 */
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { ConfirmInsidePopoverContext } from './confirmInsidePopover';

export interface ConfirmOptions {
  title: string;
  /** Plain text or markup (names in mono, a diff, a list). */
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 'danger' (default) = the red button. */
  tone?: 'danger' | 'default';
  /** What it does cannot be taken back from here: only Cmd+Enter confirms it.
   *  Required, so a new question cannot be added without saying it; in doubt, true. */
  irreversible: boolean;
  /** Set by `useConfirm` itself inside a popover that keeps its questions (the
   *  user menu, `ConfirmInsidePopoverContext`): the dialog leaves the popover
   *  open. Callers do not write it. */
  insidePopover?: boolean;
}

export type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;

export const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * useConfirm: a `window.confirm` that does NOT block the thread.
 *
 * The native one freezes the whole webview until it is answered: streaming
 * chats, terminals and the panes beside it. This keeps the same shape
 * (`if (!await confirm(...)) return;`) with the app's own dialog behind it.
 *
 * Resolves `true` on the confirm button, `false` on cancel, Escape or the veil.
 * One dialog at a time per provider.
 */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  const insidePopover = useContext(ConfirmInsidePopoverContext);
  const ask = useCallback<ConfirmFn>(
    (opts) => (ctx ? ctx(insidePopover ? { ...opts, insidePopover } : opts) : Promise.resolve(true)),
    [ctx, insidePopover],
  );
  // Outside the provider (isolated tests) there is no dialog to show: go on.
  return ask;
}
