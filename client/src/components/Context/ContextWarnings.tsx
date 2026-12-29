import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { ContextWarning } from '../../lib/api';
import '../../lib/i18n-surface-words';
import { useLocale, useT } from '../../hooks/useT';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { warningText } from './contextSourceView';
import type { ContextSource } from '../../lib/api';

interface ContextWarningsProps {
  warnings: ContextWarning[];
  /** The numbers of the same answer: the sentences are rebuilt from them. */
  analysis: { sources: ContextSource[]; totalTokens: number; budgetLimit: number; budgetPercent: number };
}

export function ContextWarnings({ warnings, analysis }: ContextWarningsProps) {
  const tr = useT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);

  if (warnings.length === 0) return null;

  return (
    <div data-testid="context-warnings" className="border-b border-app-border">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-4 py-2 text-left hover:bg-app-hover transition-colors"
      >
        <FoldArrow open={expanded} className="text-app-text-tertiary" />
        <AlertTriangle size={14} className="text-amber-500 flex-shrink-0" />
        <span className="text-compact font-medium text-amber-600 dark:text-amber-400">
          {tr('context.warnings.count', { n: warnings.length })}
        </span>
      </button>
      {expanded && (
        <div className="px-4 pb-2 space-y-1">
          {warnings.map((w, i) => (
            <div key={i} className="flex items-start gap-2 text-mini text-app-text-secondary">
              <span className="text-amber-500 mt-0.5">
                {w.type === 'budget' ? '!' : w.type === 'large-source' ? '~' : '?'}
              </span>
              <span>{warningText(w, analysis, tr, locale)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
