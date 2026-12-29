/**
 * Files staged in a thread composer until it is sent: POST /api/upload, the
 * pipeline of the native chat. Shared by a card's thread and a version's.
 */
import { useRef, useState } from 'react';
import { uploadAttachment, MAX_ATTACHMENTS, type StagedAttachment } from '../lib/attachments';

export function useStagedAttachments(onFailed: (e: unknown) => void, onUploaded: () => void, initial: StagedAttachment[] = []) {
  const [attachments, setAttachments] = useState<StagedAttachment[]>(initial);
  const [uploading, setUploading] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadFiles = async (files: FileList | File[]) => {
    setUploading(true);
    try {
      for (const file of Array.from(files).slice(0, MAX_ATTACHMENTS - attachments.length)) {
        const staged = await uploadAttachment(file);
        setAttachments((prev) => [...prev, staged]);
      }
      onUploaded();
    } catch (e) { onFailed(e); }
    finally { setUploading(false); }
  };
  return { attachments, setAttachments, uploading, fileDragOver, setFileDragOver, fileInputRef, uploadFiles };
}
