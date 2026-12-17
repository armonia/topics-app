/**
 * A PROJECT TAB'S INDICATORS (LAYOUT-USAB-04): uncommitted git changes, live
 * processes, open files and the week's budget, each a bare number with a
 * tooltip that says what it counts. What fits the tab is
 * `fitProjectTabIndicators`; the rest is said by the sidebar of the project.
 *
 * Every source is a store shared per project, never a fetch per tab: git is
 * `useGitStatus` (one poll per path, the one the project sidebar reads),
 * processes `useScripts` (one poll for the whole app), the budget
 * `useWeeklyBudgets` (one poll for every project) and the open files
 * `projectOpenFiles` (written by the project's window, no fetch at all).
 */
import { CirclePlay, FileText, GitBranch, type LucideIcon } from 'lucide-react';
import { useGitStatus } from '../../hooks/useGitStatus';
import { useScripts } from '../../hooks/useScripts';
import { useT } from '../../hooks/useT';
import { formatPct, useWeeklyBudget } from '../../hooks/useWeeklyBudgets';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { ON_FILL_TEXT_SOFT } from '../../lib/selectionStyles';
import { useProjectOpenFiles } from '../../state/projectOpenFiles';
import type { TabDensityMode } from './tabDensity';
import {
  fitProjectTabIndicators,
  indicatorPriority,
  type ProjectTabIndicator,
  type ProjectTabIndicatorKind,
} from './projectTabIndicators';

const ICON: Partial<Record<ProjectTabIndicatorKind, LucideIcon>> = { git: GitBranch, processes: CirclePlay, files: FileText };

export type BudgetTone = 'ok' | 'warn' | 'over';

/** The budget's ink: amber from 80% of the cap, red at or past it, as `WeeklyBudgetMeter`. */
export function budgetTone(usedPct: number, capPct: number): BudgetTone {
  const ratio = capPct > 0 ? usedPct / capPct : 0;
  return ratio >= 1 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok';
}

const TONE_INK: Record<BudgetTone, string> = { ok: 'text-app-text-tertiary', warn: WARNING_TEXT, over: DANGER_TEXT };

/** The indicators as drawn: the ones that fit, in order, each with its tooltip. */
export function ProjectTabIndicatorsView({
  indicators, tabPx, density, budgetTone: tone = 'ok', onFill = false,
}: {
  indicators: readonly ProjectTabIndicator[];
  /** The tab's width; undefined for a tab with the whole row. */
  tabPx: number | undefined;
  density: TabDensityMode;
  budgetTone?: BudgetTone;
  onFill?: boolean;
}) {
  const shown = fitProjectTabIndicators(indicators, tabPx, density);
  if (shown.length === 0) return null;
  return (
    <span data-testid="tab-project-indicators" className="flex shrink-0 items-center gap-1.5 text-mini leading-none tabular-nums">
      {shown.map((i) => {
        const Icon = ICON[i.kind];
        const ink = onFill ? ON_FILL_TEXT_SOFT : i.kind === 'budget' ? TONE_INK[tone] : 'text-app-text-tertiary';
        return (
          <span
            key={i.kind}
            data-testid={`tab-project-indicator-${i.kind}`}
            data-usability-priority={indicatorPriority(i.kind)}
            data-tone={i.kind === 'budget' ? tone : undefined}
            title={i.title}
            className={`flex items-center gap-0.5 ${ink}`}
          >
            {Icon && <Icon size={10} aria-hidden="true" />}
            {i.text}
          </span>
        );
      })}
    </span>
  );
}

/** The project tab's indicators, read from the shared stores of `projectPath`. */
export function ProjectTabIndicators({ projectPath, tabPx, density, onFill }: {
  projectPath: string;
  tabPx: number | undefined;
  density: TabDensityMode;
  onFill?: boolean;
}) {
  const tr = useT();
  const { gitStatus, notGit } = useGitStatus({ projectPath });
  const { runningCount } = useScripts({ projectPath });
  const openFiles = useProjectOpenFiles(projectPath);
  const budget = useWeeklyBudget(projectPath);
  const plural = (key: string, n: number) => (n === 1 ? tr(`${key}.one`) : tr(`${key}.many`, { n }));

  // Zero is not drawn: a "0" beside a name reads as something to look at.
  const indicators: ProjectTabIndicator[] = [];
  const changed = gitStatus && !notGit ? gitStatus.files?.length ?? 0 : 0;
  if (changed > 0) indicators.push({ kind: 'git', text: String(changed), title: plural('tab.indicator.git', changed) });
  if (runningCount > 0) indicators.push({ kind: 'processes', text: String(runningCount), title: plural('tab.indicator.processes', runningCount) });
  if (openFiles) indicators.push({ kind: 'files', text: String(openFiles), title: plural('tab.indicator.files', openFiles) });
  if (budget) {
    const values = { used: formatPct(budget.usedPct), cap: formatPct(budget.capPct), base: formatPct(budget.baseCapPct) };
    indicators.push({ kind: 'budget', text: tr('tab.indicator.budget', values), title: tr(`weeklyBudget.meter.title.${budget.capSource}`, values) });
  }
  return (
    <ProjectTabIndicatorsView
      indicators={indicators}
      tabPx={tabPx}
      density={density}
      budgetTone={budget ? budgetTone(budget.usedPct, budget.capPct) : 'ok'}
      onFill={onFill}
    />
  );
}
