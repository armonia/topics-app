import { Paperclip } from 'lucide-react';
import { useT } from '../../hooks/useT';
import '../../lib/i18n-surface-words';

/** What the chat shows while files are dragged over it. */
export function DropFilesOverlay() {
  const tr = useT();
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-primary/5 border-2 border-dashed border-primary/30 rounded-lg pointer-events-none">
      <div className="text-center">
        <Paperclip size={20} className="mx-auto mb-1 text-primary/50" />
        <p className="text-primary/70 font-medium text-compact">{tr('chat.drop.files')}</p>
      </div>
    </div>
  );
}
