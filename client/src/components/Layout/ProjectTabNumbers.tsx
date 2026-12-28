/**
 * The numbers on a project's tab (LAYOUT-TABS-02): files changed in git, live
 * processes, files open in the window and the quota used today over its limit.
 * Each says what it counts on hover and opens its place on click. Every source
 * is read as the app already knows it: a tab, open window or not, starts no
 * git read, no `git fetch` and no poll of its own. The quota reading is the one
 * the whole app shares, once a minute whatever the number of tabs.
 *
 * It stays mounted with no room, so the bar knows what it would take.
 */
import { useLayoutEffect } from 'react';
import { CirclePlay, FileText, GitBranch, type LucideIcon } from 'lucide-react';
import { useGitStatusPeek } from '@/hooks/useGitStatus';
import { useRunningCountPeek } from '@/hooks/useScripts';
import { useProjectQuota } from '@/hooks/useProjectQuota';
import { useProjectPausePeek } from '@/hooks/useProjectPause';
import { useActiveLocale, useT } from '@/hooks/useT';
import { TextButton } from '@/ui/primitives/Button';
import { boardIdForPath } from '@/lib/board';
import { formatPoints, quotaTone, type QuotaTone } from '@/lib/projectQuotaMeter';
import { DANGER_TEXT, WARNING_TEXT } from '@/lib/popoverStyles';
import { ON_FILL_TEXT_SOFT } from '@/lib/selectionStyles';
import { money } from '../../../../shared/usage-amount';
import { useProjectOpenFiles } from '@/state/projectOpenFiles';
import { requestProjectSection } from '@/state/projectSectionRequest';
import { fitProjectTab, projectTabWantPx, type ProjectTabKind, type ProjectTabWant } from './projectTabFit';

const ICON: Partial<Record<ProjectTabKind, LucideIcon>> = { git: GitBranch, processes: CirclePlay, files: FileText };
const TONE_INK: Record<QuotaTone, string> = { ok: 'text-app-text-tertiary', warn: WARNING_TEXT, over: DANGER_TEXT };

interface Entry { text: string; title: string }

/** The numbers as drawn: the ones that fit `roomPx`, left to right. */
export function ProjectTabNumbersView({ entries, roomPx, tone, onOpen, onFill }: {
  entries: ReadonlyMap<ProjectTabKind, Entry>;
  roomPx: number;
  tone: QuotaTone;
  onOpen: (kind: ProjectTabKind) => void;
  onFill?: boolean;
}) {
  const shown = fitProjectTab(wantsOf(entries), roomPx);
  if (shown.length === 0) return null;
  return (
    <span data-testid="tab-project-numbers" className="flex shrink-0 items-center gap-2 text-mini leading-none tabular-nums">
      {shown.map((kind) => {
        const Icon = ICON[kind];
        const entry = entries.get(kind)!;
        const ink = onFill ? ON_FILL_TEXT_SOFT : kind === 'budget' ? TONE_INK[tone] : 'text-app-text-tertiary';
        return (
          <TextButton
            tone="quiet"
            key={kind}
            tabIndex={-1}
            data-testid={`tab-project-number-${kind}`}
            data-tone={kind === 'budget' ? tone : undefined}
            title={entry.title}
            aria-label={entry.title}
            // Its own gesture: neither the tab's click nor its rename.
            onClick={(e) => { e.stopPropagation(); onOpen(kind); }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="cursor-pointer"
          >
            {/* The ink sits inside: the button's own tone must not win over it. */}
            <span className={`flex items-center gap-0.5 ${ink}`}>
              {Icon && <Icon size={10} aria-hidden="true" />}
              {entry.text}
            </span>
          </TextButton>
        );
      })}
    </span>
  );
}

const wantsOf = (entries: ReadonlyMap<ProjectTabKind, Entry>): ProjectTabWant[] =>
  Array.from(entries, ([kind, entry]) => ({ kind, px: projectTabWantPx(kind, entry.text) }));

export function ProjectTabNumbers({ paneId, projectPath, roomPx, onWant, onActivate, onFill }: {
  paneId: string;
  projectPath: string;
  /** Px the bar gave this tab on top of its name. */
  roomPx: number;
  onWant: (paneId: string, wants: readonly ProjectTabWant[]) => void;
  onActivate: (paneId: string) => void;
  onFill?: boolean;
}) {
  const tr = useT();
  const locale = useActiveLocale();
  const { gitStatus, notGit } = useGitStatusPeek(projectPath);
  const runningCount = useRunningCountPeek(projectPath);
  const openFiles = useProjectOpenFiles(projectPath);
  const projectId = boardIdForPath(projectPath);
  const row = useProjectQuota().quota?.projects.find((p) => p.projectId === projectId);
  const pause = useProjectPausePeek(projectId);

  const entries = new Map<ProjectTabKind, Entry>();
  // A zero is not written: a "0" beside a name reads as something to look at.
  const count = (kind: 'git' | 'processes' | 'files', n: number) => {
    if (n > 0) entries.set(kind, { text: String(n), title: n === 1 ? tr(`tab.project.${kind}.one`) : tr(`tab.project.${kind}.many`, { n }) });
  };
  count('git', gitStatus && !notGit ? gitStatus.files?.length ?? 0 : 0);
  count('processes', runningCount);
  count('files', openFiles);
  const used = row ? row.measured24h ?? row.points24h : null;
  const limit = row?.limit ?? null;
  if (row && used !== null && (limit !== null || used > 0)) {
    const currency = row.limitUnit === 'currency';
    // A limit written in money is measured in cents.
    const write = (n: number) => (currency ? money(n, locale) : `${formatPoints(n)}%`);
    const values = { points: formatPoints(used), limit: limit === null ? '' : formatPoints(limit) };
    let title = tr(limit === null ? 'projectQuota.meterNoLimit' : 'projectQuota.meter', values);
    if (currency) title = tr('tab.project.spend', { used: write(used) });
    if (pause.paused) title = tr(`projectPause.title.${pause.reason === 'hold-until-tomorrow' ? 'hold' : 'limit'}`);
    entries.set('budget', { text: limit === null ? write(used) : `${write(used)}/${write(limit)}`, title });
  }
  const tone: QuotaTone = pause.paused ? 'over' : quotaTone(used, limit);

  const wants = wantsOf(entries);
  const signature = wants.map((w) => `${w.kind}:${w.px}`).join(' ');
  useLayoutEffect(() => {
    onWant(paneId, wants);
    return () => onWant(paneId, []);
    // `signature` is the content of `wants`, a new array at every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, signature, onWant]);

  const open = (kind: ProjectTabKind) => {
    if (kind === 'budget') {
      window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'dashboard' } }));
      return;
    }
    onActivate(paneId);
    requestProjectSection(projectPath, kind);
  };

  return <ProjectTabNumbersView entries={entries} roomPx={roomPx} tone={tone} onOpen={open} onFill={onFill} />;
}
