/** One layer of what a model reads: its name, its weight, what is in it and where it is changed. */
import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';

interface HarnessLayerProps {
  id: string;
  title: string;
  hint: string;
  weight: string;
  /** The raw number behind `weight`, for who compares two screens. */
  tokens?: number;
  where: ReactNode;
  children?: ReactNode;
}

export function HarnessLayer({ id, title, hint, weight, tokens, where, children }: HarnessLayerProps) {
  const tr = useT();
  return (
    <li data-testid={`harness-layer-${id}`} className="rounded border border-app-border p-3">
      <div className="flex items-baseline gap-2">
        <span className="text-prose font-medium text-app-text">{title}</span>
        <span data-testid={`harness-weight-${id}`} data-tokens={tokens} className="ml-auto text-mini tabular-nums text-app-text-secondary">{weight}</span>
      </div>
      <p className="mt-0.5 text-mini text-app-text-muted">{hint}</p>
      {children}
      <p className="mt-1.5 text-mini text-app-text-muted">
        {tr('system.harness.changeAt')}: <span data-testid={`harness-where-${id}`}>{where}</span>
      </p>
    </li>
  );
}
