/**
 * A project tab shows its git changes, live processes, open files and budget
 * when the bar has room, each with a tooltip that says what it counts; as the
 * room shrinks they leave in the order files, processes, git, budget last, and
 * the label never goes under its minimum width.
 * @covers LAYOUT-USAB-04
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { tabDensity } from './tabDensity';
import { TAB_W, TAB_W_PROJECT } from './tabWidths';
import {
  PROJECT_TAB_DROP_ORDER,
  PROJECT_TAB_TITLE_MIN_PX,
  fitProjectTabIndicators,
  indicatorWidthPx,
  projectTabChromePx,
  type ProjectTabIndicator,
} from './projectTabIndicators';
import { ProjectTabIndicatorsView, budgetTone } from './ProjectTabIndicators';
import { countOpenFiles, projectOpenFiles, reportProjectOpenFiles } from '../../state/projectOpenFiles';

const GIT: ProjectTabIndicator = { kind: 'git', text: '3', title: '3 files with uncommitted git changes' };
const PROCESSES: ProjectTabIndicator = { kind: 'processes', text: '2', title: '2 project processes running' };
const FILES: ProjectTabIndicator = { kind: 'files', text: '4', title: '4 files open in the project tabs' };
const BUDGET: ProjectTabIndicator = { kind: 'budget', text: '1%/30%', title: '1% of the Claude week used, cap 30%' };
const ALL = [BUDGET, FILES, PROCESSES, GIT];

const kinds = (list: readonly ProjectTabIndicator[]) => list.map((i) => i.kind);
const widthOf = (list: readonly ProjectTabIndicator[]) =>
  list.reduce((sum, i) => sum + indicatorWidthPx(i), 0) + 6 * Math.max(0, list.length - 1);

describe('indicators with room', () => {
  test('a project tab alone in a 1440 bar shows git, processes and budget, in that order', () => {
    const plan = tabDensity(1440, 4, 28, [{ naturalPx: TAB_W_PROJECT, active: true }]);
    expect(plan.mode).toBe('full');
    expect(kinds(fitProjectTabIndicators([BUDGET, PROCESSES, GIT], plan.widths[0], plan.mode))).toEqual(['git', 'processes', 'budget']);
  });

  test('at full width all four fit, open files included', () => {
    expect(kinds(fitProjectTabIndicators(ALL, TAB_W_PROJECT, 'full'))).toEqual(['git', 'processes', 'files', 'budget']);
  });

  test('a project tab is wider than a plain tab, to carry them', () => {
    expect(TAB_W_PROJECT).toBeGreaterThan(TAB_W);
  });

  test('each indicator is drawn with its tooltip and its priority', () => {
    const html = renderToStaticMarkup(<ProjectTabIndicatorsView indicators={[BUDGET, PROCESSES, GIT]} tabPx={TAB_W_PROJECT} density="full" />);
    expect(html).toContain(`data-testid="tab-project-indicator-git" data-usability-priority="3" title="${GIT.title}"`);
    expect(html).toContain(`data-testid="tab-project-indicator-processes" data-usability-priority="2" title="${PROCESSES.title}"`);
    expect(html).toContain(`data-testid="tab-project-indicator-budget" data-usability-priority="4" data-tone="ok" title="${BUDGET.title}"`);
    expect(html).toContain('1%/30%</span>');
    expect(html.indexOf('indicator-git')).toBeLessThan(html.indexOf('indicator-processes'));
    expect(html.indexOf('indicator-processes')).toBeLessThan(html.indexOf('indicator-budget'));
  });

  test('nothing to say draws nothing', () => {
    expect(renderToStaticMarkup(<ProjectTabIndicatorsView indicators={[]} tabPx={TAB_W_PROJECT} density="full" />)).toBe('');
  });

  test('the budget turns amber from 80% of the cap and red at it', () => {
    expect(budgetTone(1, 30)).toBe('ok');
    expect(budgetTone(24, 30)).toBe('warn');
    expect(budgetTone(30, 30)).toBe('over');
  });
});

describe('ordered fall', () => {
  test('the drop order is files, processes, git, budget', () => {
    expect(PROJECT_TAB_DROP_ORDER).toEqual(['files', 'processes', 'git', 'budget']);
  });

  test('shrinking the tab px by px drops files, then processes, then git, then budget', () => {
    const seen: string[][] = [];
    for (let px = TAB_W_PROJECT; px >= 0; px--) {
      const shown = kinds(fitProjectTabIndicators(ALL, px, 'full'));
      if (seen.length === 0 || seen[seen.length - 1]!.join() !== shown.join()) seen.push(shown);
    }
    expect(seen).toEqual([
      ['git', 'processes', 'files', 'budget'],
      ['git', 'processes', 'budget'],
      ['git', 'budget'],
      ['budget'],
      [],
    ]);
  });

  test('whatever the width, the label keeps its minimum', () => {
    for (const density of ['full', 'compact'] as const) {
      for (let px = TAB_W_PROJECT; px >= 0; px--) {
        const shown = fitProjectTabIndicators(ALL, px, density);
        if (shown.length === 0) continue;
        expect(px - projectTabChromePx(density) - widthOf(shown)).toBeGreaterThanOrEqual(PROJECT_TAB_TITLE_MIN_PX);
      }
    }
  });

  test('the budget stays while the title has its minimum, then leaves too', () => {
    const budgetOnly = projectTabChromePx('full') + PROJECT_TAB_TITLE_MIN_PX + indicatorWidthPx(BUDGET);
    expect(kinds(fitProjectTabIndicators(ALL, budgetOnly, 'full'))).toEqual(['budget']);
    expect(kinds(fitProjectTabIndicators(ALL, budgetOnly - 1, 'full'))).toEqual([]);
  });

  test('with ten tabs beside it the bar squeezes the tab and the indicators leave in order', () => {
    const tabs = [{ naturalPx: TAB_W_PROJECT, active: true }, ...Array.from({ length: 10 }, () => ({ naturalPx: TAB_W, active: false }))];
    const sequence: string[][] = [];
    for (let bar = 2400; bar >= 300; bar -= 10) {
      const plan = tabDensity(bar, 4, 28, tabs);
      const shown = kinds(fitProjectTabIndicators(ALL, plan.widths[0], plan.mode));
      if (sequence.length === 0 || sequence[sequence.length - 1]!.join() !== shown.join()) sequence.push(shown);
    }
    expect(sequence[0]).toEqual(['git', 'processes', 'files', 'budget']);
    expect(sequence[sequence.length - 1]).toEqual([]);
    // Each step only takes away, and in the declared order.
    for (let i = 1; i < sequence.length; i++) {
      const gone = sequence[i - 1]!.filter((k) => !sequence[i]!.includes(k));
      expect(sequence[i]!.every((k) => sequence[i - 1]!.includes(k))).toBe(true);
      const firstGone = PROJECT_TAB_DROP_ORDER.findIndex((k) => gone.includes(k as never));
      expect(PROJECT_TAB_DROP_ORDER.slice(0, firstGone).every((k) => !sequence[i]!.includes(k))).toBe(true);
    }
  });

  test('a squeezed square tab shows none, a tab with the whole row shows all', () => {
    expect(fitProjectTabIndicators(ALL, 96, 'square')).toEqual([]);
    expect(kinds(fitProjectTabIndicators(ALL, undefined, 'full'))).toEqual(['git', 'processes', 'files', 'budget']);
  });
});

describe('open files of a project', () => {
  test('one per path, only file tabs: a file and its diff are one file', () => {
    expect(countOpenFiles([
      { type: 'file', filePath: '/p/a.ts' },
      { type: 'file', filePath: '/p/a.ts' },
      { type: 'file', filePath: '/p/b.ts' },
      { type: 'chat' },
      { type: 'terminal' },
    ])).toBe(2);
  });

  test('a project window reports its count, unknown until it does', () => {
    expect(projectOpenFiles('/projects/never-mounted')).toBeNull();
    reportProjectOpenFiles('/projects/topics-app', [{ type: 'file', filePath: '/projects/topics-app/x.ts' }]);
    expect(projectOpenFiles('/projects/topics-app')).toBe(1);
  });
});
