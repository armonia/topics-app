/**
 * The numbers on a project's tab: which fit the leftover, and what the tab draws.
 * @covers LAYOUT-TABS-02
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { fitProjectTab, projectTabWantPx, shareLeftover, type ProjectTabWant } from './projectTabFit';
import { ProjectTabNumbersView } from './ProjectTabNumbers';
import { reportProjectOpenFiles, useProjectOpenFiles } from '@/state/projectOpenFiles';

const all: ProjectTabWant[] = [
  { kind: 'git', px: 30 }, { kind: 'processes', px: 30 }, { kind: 'files', px: 30 }, { kind: 'budget', px: 60 },
];

describe('what fits beside the name', () => {
  test('files leave first, then processes, then git, the budget last', () => {
    expect(fitProjectTab(all, 150)).toEqual(['git', 'processes', 'files', 'budget']);
    expect(fitProjectTab(all, 149)).toEqual(['git', 'processes', 'budget']);
    expect(fitProjectTab(all, 119)).toEqual(['git', 'budget']);
    expect(fitProjectTab(all, 89)).toEqual(['budget']);
    expect(fitProjectTab(all, 59)).toEqual([]);
  });

  test('every project tab gets its first number before any gets its second', () => {
    const extra = shareLeftover(150, new Map([['a', all], ['b', all]]));
    expect([extra.get('a'), extra.get('b')]).toEqual([90, 60]);
  });

  test('the budget, written as used over limit, takes no icon', () => {
    expect(projectTabWantPx('budget', '1%/30%')).toBeLessThan(projectTabWantPx('git', '1%/30%'));
  });
});

describe('what the tab draws', () => {
  const draw = (roomPx: number) => renderToStaticMarkup(
    <ProjectTabNumbersView
      entries={new Map([['git', { text: '3', title: 'git changes' }], ['budget', { text: '1%/30%', title: 'today' }]])}
      roomPx={roomPx}
      tone="warn"
      onOpen={() => {}}
    />,
  );

  test('the numbers in order, each with what it counts, the quota in its tone', () => {
    const html = draw(200);
    expect(html.indexOf('tab-project-number-git')).toBeLessThan(html.indexOf('tab-project-number-budget'));
    expect(html).toContain('title="git changes"');
    expect(html).toContain('data-tone="warn"');
    expect(html).toContain('1%/30%');
  });

  test('nothing with no room', () => {
    expect(draw(0)).toBe('');
  });
});

describe('the files a project has open', () => {
  function Count() { return <>{useProjectOpenFiles('/srv/demo')}</>; }

  test('one per path, whatever else is in the window', () => {
    reportProjectOpenFiles('/srv/demo', [
      { type: 'file', filePath: '/srv/demo/a.ts' },
      { type: 'file', filePath: '/srv/demo/b.ts' },
      { type: 'file', filePath: '/srv/demo/a.ts' },
      { type: 'chat' },
    ]);
    expect(renderToStaticMarkup(<Count />)).toBe('2');
  });
});
