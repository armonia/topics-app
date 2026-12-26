import { useEffect, useRef, useState } from 'react';
import { Dialog, DialogButton } from '@/components/Shared/Dialog';
import { useT } from '@/hooks/useT';
import { DeletionError, deleteForever, previewDeletion } from '@/lib/deleteChat';
import type { DeletionPreview } from '../../../../shared/delete-chat';

const cardKey = (c: { storeId: string; file: string }) => `${c.storeId}\n${c.file}`;

/** The one confirmation of «delete forever» (mounted per chat: unmounting forgets it). */
export function DeleteChatDialog({ topic, onClose }: { topic: { id: string; name: string }; onClose: () => void }) {
  const tr = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<DeletionPreview | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DeletionError | null>(null);

  const load = (live: () => boolean) => previewDeletion(topic.id)
    .then((p) => { if (live()) setPreview(p); })
    .catch((e: unknown) => { if (live()) setError(e instanceof DeletionError ? e : new DeletionError(String(e))); });

  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` is new on every render, the survey runs once per chat
  }, [topic.id]);

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await deleteForever(topic.id, { token: preview.token, cards: preview.memoryCards.filter((c) => ticked.has(cardKey(c))).map(({ storeId, file }) => ({ storeId, file })) });
      onClose();
    } catch (e) {
      setError(e instanceof DeletionError ? e : new DeletionError(String(e)));
      // The token is single use: a second try needs a fresh survey.
      setPreview(null);
      await load(() => true);
      setBusy(false);
    }
  };

  const toggle = (key: string) => setTicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  return (
    <Dialog
      question
      width="ask"
      title={tr('deleteChat.title')}
      // Once the deletion runs there is nothing left to cancel.
      onClose={busy ? () => {} : onClose}
      initialFocusRef={cancelRef}
      testId="delete-chat-dialog"
      footer={
        <>
          <DialogButton ref={cancelRef} onClick={onClose} disabled={busy}>{tr('common.cancel')}</DialogButton>
          <DialogButton tone="danger" onClick={() => { void confirm(); }} disabled={busy || !preview}>
            {busy ? tr('deleteChat.deleting') : tr('deleteChat.confirm')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-2 wrap-break-word">
        <p>{tr('deleteChat.goes', { name: topic.name })}</p>
        {!preview && !error && <p className="text-app-text-muted">{tr('deleteChat.loading')}</p>}
        {preview && <>
          <p>{tr('deleteChat.counts', { messages: String(preview.messages), files: String(preview.files) })}</p>
          {preview.sharedFiles > 0 && <p>{tr('deleteChat.shared', { n: String(preview.sharedFiles) })}</p>}
          {preview.childChats > 0 && <p data-testid="delete-chat-children">{tr('deleteChat.children', { n: String(preview.childChats) })}</p>}
          {preview.turnRunning && <p>{tr('deleteChat.running')}</p>}
          {preview.memoryCards.length > 0 && (
            <fieldset className="flex flex-col gap-1">
              <legend className="mb-1">{tr('deleteChat.cards')}</legend>
              {preview.memoryCards.map((card) => (
                <label key={cardKey(card)} className="flex items-start gap-2 py-0.5 coarse:py-2">
                  <input type="checkbox" className="mt-1" checked={ticked.has(cardKey(card))} disabled={busy} onChange={() => toggle(cardKey(card))} />
                  <span className="min-w-0">
                    <strong>{card.name}</strong> <span className="text-app-text-muted">({card.store})</span>
                    {card.description && <span className="block text-compact text-app-text-muted">{card.description}</span>}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {preview.cardsWithoutOrigin > 0 && <p className="text-app-text-muted">{tr('deleteChat.noOrigin', { n: String(preview.cardsWithoutOrigin) })}</p>}
          {preview.unreachableEngines.length > 0 && <p>{tr('deleteChat.unreachable', { engines: preview.unreachableEngines.join(', ') })}</p>}
        </>}
        <p className="text-app-text-muted">{tr('deleteChat.backup')}</p>
        {error && (
          <div role="alert" className="text-red-500">
            {error.failures.length === 0
              ? <p>{tr('deleteChat.error', { error: error.message })}</p>
              : <>
                <p>{tr('deleteChat.failed')}</p>
                <ul className="list-disc pl-4">
                  {error.failures.map((f) => <li key={f.part}>{tr(`deleteChat.part.${f.part}`)}: {f.detail}</li>)}
                </ul>
              </>}
          </div>
        )}
      </div>
    </Dialog>
  );
}
