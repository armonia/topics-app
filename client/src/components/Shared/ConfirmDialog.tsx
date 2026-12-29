import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { Dialog, DialogButton } from './Dialog';

/**
 * ONE confirmation dialog for the destructive actions.
 *
 * There used to be THREE copies of it, identical line by line (delete a file
 * in FileExplorer, delete a branch in BranchList, discard changes in
 * GitChanges): same markup, same veil, same `useEffect` with Escape bound to
 * `document`. Three copies mean three places to fix the same defect, and all
 * three were defective in the same three ways:
 *
 *   - no `role="dialog"`, so the `hasOpenModalSurface` gate could not see
 *     them and Escape, while closing the confirmation, also killed the AI
 *     turn running behind it;
 *   - no focus trap and no initial focus: from the keyboard the first Tab
 *     left into the covered page, and on a dialog asking "shall I delete
 *     this?" you could not even tell which button you were on;
 *   - Escape on `document` instead of in capture on `window`: with two nested
 *     dialogs both answered.
 *
 * All of that now lives in the shell every dialog shares (`Dialog`).
 *
 * From the keyboard (`lib/answerKeys.ts`): Esc cancels, Enter does the main
 * action, and what cannot be undone takes Cmd+Enter while plain Enter does
 * nothing. The focus starts on the card and not on a button, where a reflex
 * Enter would give an answer nobody chose.
 */
export interface ConfirmDialogProps {
  title: string;
  /** Il corpo: testo, o markup se serve (nomi di file in mono, elenchi…). */
  children: ReactNode;
  /** Etichetta del tasto che conferma (l'interfaccia è in inglese). */
  confirmLabel?: string;
  cancelLabel?: string;
  /** 'danger' (default) = tasto rosso: cancella, scarta, forza. */
  tone?: 'danger' | 'default';
  /** What it does cannot be taken back from here: it takes Cmd+Enter. Not the
   *  same as `tone`, which is only the colour. In doubt, true. */
  irreversible: boolean;
  /** Spegne il tasto che conferma: il dialogo sta ancora contando cosa tocca,
   *  oppure non c'è niente da fare. Un tasto distruttivo attivo prima di sapere
   *  su cosa cade è la stessa promessa a vuoto che il dialogo serve a evitare. */
  confirmDisabled?: boolean;
  /** Asked from inside a popover that keeps its questions (the user menu): the
   *  popover stays open behind the dialog (`useModalDialog` `shelterRef`). */
  insidePopover?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  irreversible,
  confirmDisabled = false,
  insidePopover = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const tr = useT();
  // The two buttons of a destructive dialog were `'Confirm'` and `'Cancel'`,
  // hard-coded as defaults. A caller that translated its own title therefore
  // shipped "Sposta nel cestino" next to an English "Cancel": the mixed
  // language showed up exactly where a person is about to lose something.
  const confirmWord = confirmLabel ?? tr('common.confirm');
  const cancelWord = cancelLabel ?? tr('common.cancel');

  return (
    <Dialog
      question
      width="ask"
      title={title}
      onClose={onCancel}
      insidePopover={insidePopover}
      footer={
        <>
          <DialogButton onClick={onCancel}>{cancelWord}</DialogButton>
          <DialogButton tone={tone === 'danger' ? 'danger' : 'primary'} mainKey={irreversible ? 'mod' : 'enter'} onClick={onConfirm} disabled={confirmDisabled}>{confirmWord}</DialogButton>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
