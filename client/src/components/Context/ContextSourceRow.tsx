import { useState, useRef, useEffect } from 'react';
import { mayHoldKeys } from '../../../../shared/secret-names';
import { ChevronRight, ChevronDown, Copy, Eye, EyeOff, Edit3, FileText, Save, X } from 'lucide-react';
import { CONTEXT_PREVIEW_CHARS } from '../../../../shared/context-layers';
import type { ContextSource } from '../../lib/api';
import { useT } from '../../hooks/useT';
import { useTokenText } from '../../hooks/useTokenText';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { useToast } from '../Shared/Toast';
import { LAYER_COLOR, LAYER_ICON, sourceName } from './contextSourceView';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

interface ContextSourceRowProps {
  source: ContextSource;
  onToggle?: (id: string, enabled: boolean) => void;
  /**
   * How the row edits its source. `read` answers the WHOLE text: `preview` is
   * cut at 200 characters, and an editor filled from it saved the cut back over
   * the original. `save` answers whether it was written.
   */
  edit?: { read: () => Promise<string>; save: (content: string) => Promise<boolean> };
  /** What an empty source says when it is opened. */
  emptyText?: string;
  /** Where the text being edited is kept until it is saved. */
  draftKey?: string;
}

export function ContextSourceRow({ source, onToggle, edit, emptyText, draftKey }: ContextSourceRowProps) {
  const tr = useT();
  const tokens = useTokenText();
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedContent, setSavedContent] = useState('');
  const [editContent, setEditContent, clearEditContent, contentConflict] = useTextDraft(draftKey && !mayHoldKeys(source.label) ? draftKey : null, savedContent);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [editing]);

  const Icon = LAYER_ICON[source.layer];
  const name = sourceName(source, tr);

  const startEdit = async () => {
    if (!edit || busy) return;
    setBusy(true);
    try {
      setSavedContent(await edit.read());
      setEditing(true);
      setExpanded(true);
    } catch {
      toast.error(tr('system.harness.loadFailed'));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!edit || busy || contentConflict) return;
    setBusy(true);
    const saved = await edit.save(editContent).catch(() => false);
    setBusy(false);
    // A failed save keeps the editor open: closing it would throw the text away.
    if (saved) { clearEditContent(editContent); setSavedContent(editContent); setEditing(false); }
    else toast.error(tr('system.harness.saveFailed'));
  };

  const copy = useCopyWithToast();
  // The header's buttons (expand, edit, toggle) plus copies of the label and preview.
  const sourceMenu = useObjectMenu({
    label: name,
    testId: 'context-source-row-menu',
    items: [
      expanded
        ? { id: 'collapse', label: tr('objectMenu.collapse'), icon: ChevronDown, run: () => setExpanded(false) }
        : { id: 'expand', label: tr('objectMenu.expand'), icon: ChevronRight, run: () => setExpanded(true) },
      !!edit && !editing && { id: 'edit', label: tr('objectMenu.edit'), icon: Edit3, run: () => { void startEdit(); } },
      onToggle && (source.enabled
        ? { id: 'disable', label: tr('objectMenu.disable'), icon: EyeOff, run: () => onToggle(source.id, false) }
        : { id: 'enable', label: tr('objectMenu.enable'), icon: Eye, run: () => onToggle(source.id, true) }),
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(name), separated: true },
      !!source.preview && { id: 'copy-text', label: tr('objectMenu.copyText'), icon: FileText, run: () => copy(source.preview!) },
    ],
  });

  const switchLabel = source.enabled ? tr('objectMenu.disable') : tr('objectMenu.enable');
  return (
    <div {...sourceMenu.target} data-testid="context-source-row" data-source={source.id} className={`border-b border-app-border last:border-b-0 transition-colors ${!source.enabled ? 'opacity-50' : ''}`}>
      {sourceMenu.menu}
      {/* Row header */}
      <div className="flex items-center gap-2 px-4 py-2 hover:bg-app-hover/50 transition-colors">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-label={`${expanded ? tr('objectMenu.collapse') : tr('objectMenu.expand')}: ${name}`}
          className="w-4 h-4 flex items-center justify-center text-app-text-tertiary flex-shrink-0"
        >
          <FoldArrow open={expanded} />
        </button>
        <Icon size={13} aria-hidden="true" className="flex-shrink-0" style={{ color: LAYER_COLOR[source.layer] }} />
        <span className="text-compact text-app-text truncate flex-1 min-w-0" title={name}>{name}</span>

        {/* Token count */}
        <span className="text-mini text-app-text-muted tabular-nums flex-shrink-0">
          {tokens(source.tokens)}
          {!source.countInBudget && <span className="ml-1 text-app-text-muted italic">({tr('system.harness.notCounted')})</span>}
        </span>

        {/* Edit button */}
        {edit && !editing && (
          <button
            type="button"
            data-testid="context-source-edit"
            disabled={busy}
            onClick={(e) => { e.stopPropagation(); void startEdit(); }}
            className="w-6 h-6 flex items-center justify-center rounded hover:bg-app-hover text-app-text-tertiary hover:text-primary transition-colors flex-shrink-0"
            title={tr('objectMenu.edit')}
            aria-label={`${tr('objectMenu.edit')}: ${name}`}
          >
            <Edit3 size={12} />
          </button>
        )}

        {/* Toggle */}
        {onToggle && (
          <button
            type="button"
            data-testid="context-source-toggle"
            aria-pressed={source.enabled}
            onClick={(e) => { e.stopPropagation(); onToggle(source.id, !source.enabled); }}
            className={`w-6 h-6 flex items-center justify-center rounded transition-colors flex-shrink-0 ${
              source.enabled
                ? 'text-primary hover:bg-primary/10'
                : 'text-app-text-muted hover:bg-app-hover'
            }`}
            title={switchLabel}
            aria-label={`${switchLabel}: ${name}`}
          >
            {source.enabled ? <Eye size={12} /> : <EyeOff size={12} />}
          </button>
        )}
      </div>

      {/* Expanded content */}
      {expanded && (
        <div className="px-4 pb-3 pl-10">
          {editing ? (
            <div className="space-y-2">
              <DraftConflict conflict={contentConflict} />
              <textarea
                ref={textareaRef}
                data-testid="context-source-editor"
                aria-label={name}
                value={editContent}
                onChange={e => setEditContent(e.target.value)}
                className="w-full px-2 py-1.5 border border-app-border-light rounded text-mini bg-surface dark:bg-elevated text-app-text font-mono resize-y min-h-20 focus:outline-none focus:ring-1 focus:ring-primary"
                rows={6}
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="context-source-save"
                  disabled={busy}
                  onClick={() => { void saveEdit(); }}
                  className="flex items-center gap-1 px-2 py-1 text-mini bg-primary text-white rounded hover:bg-primary-hover transition-colors disabled:opacity-40"
                >
                  <Save size={10} /> {tr('common.save')}
                </button>
                <button
                  type="button"
                  data-testid="context-source-cancel"
                  onClick={() => { clearEditContent(); setEditing(false); }}
                  className="flex items-center gap-1 px-2 py-1 text-mini text-app-text-secondary hover:bg-app-hover rounded transition-colors"
                >
                  <X size={10} /> {tr('common.cancel')}
                </button>
              </div>
            </div>
          ) : source.preview ? (
            <>
              <p className="mb-1 text-mini text-app-text-muted">
                {tr(source.preview.length >= CONTEXT_PREVIEW_CHARS ? 'system.harness.sentTextStart' : 'system.harness.sentText')}
              </p>
              <div className="text-mini text-app-text-secondary font-mono whitespace-pre-wrap break-words line-clamp-6 bg-black/3 dark:bg-white/3 rounded p-2">
                {source.preview}
              </div>
            </>
          ) : (
            <div className="text-mini text-app-text-muted italic">{emptyText ?? tr('system.harness.noText')}</div>
          )}
        </div>
      )}
    </div>
  );
}
