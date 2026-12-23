import { useState, useRef, useEffect } from 'react';
import { ChevronRight, ChevronDown, Copy, Eye, EyeOff, Edit3, FileText, Save, X } from 'lucide-react';
import type { ContextSource } from '../../lib/api';
import { useT } from '../../hooks/useT';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';

const CATEGORY_ICONS: Record<string, string> = {
  memory: '\u{1F7E3}',    // purple circle
  prompt: '\u{2728}',     // sparkles
  template: '\u{1F4C4}',  // page
  file: '\u{1F4CE}',      // paperclip
  pinned: '\u{1F4CC}',    // pushpin
};

const CATEGORY_COLORS: Record<string, string> = {
  memory: '#8b5cf6',
  prompt: '#f59e0b',
  template: '#22c55e',
  file: '#ef4444',
  pinned: '#06b6d4',
};

interface ContextSourceRowProps {
  source: ContextSource;
  onToggle?: (id: string, enabled: boolean) => void;
  onEdit?: (id: string, content: string) => void;
}

export function ContextSourceRow({ source, onToggle, onEdit }: ContextSourceRowProps) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [editing]);

  const formatTokens = (n: number) => {
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return n.toString();
  };

  const icon = CATEGORY_ICONS[source.category] || '\u{2753}';
  const color = CATEGORY_COLORS[source.category] || '#6b7280';

  const handleStartEdit = () => {
    setEditContent(source.preview || '');
    setEditing(true);
    setExpanded(true);
  };

  const handleSaveEdit = () => {
    onEdit?.(source.id, editContent);
    setEditing(false);
  };

  const handleCancelEdit = () => {
    setEditing(false);
  };

  const tr = useT();
  const copy = useCopyWithToast();
  // The header's buttons (expand, edit, toggle) plus copies of the label and preview.
  const sourceMenu = useObjectMenu({
    label: source.label,
    testId: 'context-source-row-menu',
    items: [
      expanded
        ? { id: 'collapse', label: tr('objectMenu.collapse'), icon: ChevronDown, run: () => setExpanded(false) }
        : { id: 'expand', label: tr('objectMenu.expand'), icon: ChevronRight, run: () => setExpanded(true) },
      source.editable && !editing && { id: 'edit', label: tr('objectMenu.edit'), icon: Edit3, run: handleStartEdit },
      onToggle && (source.enabled
        ? { id: 'disable', label: tr('objectMenu.disable'), icon: EyeOff, run: () => onToggle(source.id, false) }
        : { id: 'enable', label: tr('objectMenu.enable'), icon: Eye, run: () => onToggle(source.id, true) }),
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(source.label), separated: true },
      !!source.preview && { id: 'copy-text', label: tr('objectMenu.copyText'), icon: FileText, run: () => copy(source.preview!) },
    ],
  });

  return (
    <div {...sourceMenu.target} data-testid="context-source-row" className={`border-b border-app-border last:border-b-0 transition-colors ${!source.enabled ? 'opacity-50' : ''}`}>
      {sourceMenu.menu}
      {/* Row header */}
      <div className="flex items-center gap-2 px-4 py-2 hover:bg-app-hover/50 transition-colors">
        <button
          onClick={() => setExpanded(!expanded)}
          className="w-4 h-4 flex items-center justify-center text-app-text-tertiary flex-shrink-0"
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        <span className="text-prose leading-none flex-shrink-0">{icon}</span>
        <span className="text-compact text-app-text truncate flex-1 min-w-0">{source.label}</span>

        {/* Token count */}
        <span className="text-mini text-app-text-muted tabular-nums flex-shrink-0">
          ~{formatTokens(source.tokens)} tok
          {!source.countInBudget && <span className="ml-1 text-app-text-muted italic">(archive)</span>}
        </span>

        {/* Edit button */}
        {source.editable && !editing && (
          <button
            onClick={(e) => { e.stopPropagation(); handleStartEdit(); }}
            className="w-6 h-6 flex items-center justify-center rounded hover:bg-app-hover text-app-text-tertiary hover:text-primary transition-colors flex-shrink-0"
            title={tr('names.edit')}
          >
            <Edit3 size={12} />
          </button>
        )}

        {/* Toggle */}
        {onToggle && (
          <button
            onClick={(e) => { e.stopPropagation(); onToggle(source.id, !source.enabled); }}
            className={`w-6 h-6 flex items-center justify-center rounded transition-colors flex-shrink-0 ${
              source.enabled
                ? 'text-primary hover:bg-primary/10'
                : 'text-app-text-muted hover:bg-app-hover'
            }`}
            title={source.enabled ? tr('names.disableSource') : tr('names.enableSource')}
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
              <textarea
                ref={textareaRef}
                value={editContent}
                onChange={e => setEditContent(e.target.value)}
                className="w-full px-2 py-1.5 border border-app-border-light rounded text-mini bg-surface dark:bg-elevated text-app-text font-mono resize-y min-h-20 focus:outline-none focus:ring-1 focus:ring-primary"
                rows={6}
              />
              <div className="flex items-center gap-2">
                <button
                  onClick={handleSaveEdit}
                  className="flex items-center gap-1 px-2 py-1 text-mini bg-primary text-white rounded hover:bg-primary-hover transition-colors"
                >
                  <Save size={10} /> Save
                </button>
                <button
                  onClick={handleCancelEdit}
                  className="flex items-center gap-1 px-2 py-1 text-mini text-app-text-secondary hover:bg-app-hover rounded transition-colors"
                >
                  <X size={10} /> Cancel
                </button>
              </div>
            </div>
          ) : source.preview ? (
            <div className="text-mini text-app-text-secondary font-mono whitespace-pre-wrap break-words line-clamp-6 bg-black/3 dark:bg-white/3 rounded p-2">
              {source.preview}
            </div>
          ) : (
            <div className="text-mini text-app-text-muted italic">No content</div>
          )}
          {/* Color indicator bar */}
          <div className="mt-1.5 h-0.5 rounded-full" style={{ backgroundColor: color, width: '100%', opacity: 0.3 }} />
        </div>
      )}
    </div>
  );
}
