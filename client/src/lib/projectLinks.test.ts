/** @covers PROJECT-LINKS-02 */
import { describe, expect, test } from 'bun:test';
import { linksToConfirm, splitSubjects, type ProjectLinkSubject } from './projectLinks';

const subject = (id: string, name: string, projectId?: string, kind: 'job' | 'channel' = 'job'): ProjectLinkSubject =>
  ({ kind, id, name, service: null, enabled: true, movesRun: false, suggestion: projectId ? { projectId, reason: 'name' } : null });
const VIEW = {
  projects: [{ id: 'z', name: 'Harbor' }, { id: 'a', name: 'Atlas' }],
  subjects: [subject('1', 'Harbor backup', 'z'), subject('2', 'Weather'), subject('3', 'Atlas report', 'a'), subject('4', '#atlas', 'a', 'channel')],
};

describe('the proposals panel', () => {
  test('proposals come first, by project, and the search narrows both lists', () => {
    const all = splitSubjects(VIEW, '');
    expect(all.proposed.map((s) => s.id)).toEqual(['4', '3', '1']);
    expect(all.rest.map((s) => s.id)).toEqual(['2']);
    expect(splitSubjects(VIEW, 'weather')).toEqual({ proposed: [], rest: [VIEW.subjects[1]!] });
  });
  test('a yes carries the proposals, the changed project and the hand-picked row, never an unticked one', () => {
    expect(linksToConfirm(VIEW.subjects, {})).toHaveLength(3);
    expect(linksToConfirm(VIEW.subjects, {
      'job:1': { projectId: 'a', on: true }, 'job:2': { projectId: 'z', on: true }, 'job:3': { projectId: 'a', on: false }, 'channel:4': { projectId: '', on: true },
    })).toEqual([{ kind: 'job', id: '1', projectId: 'a' }, { kind: 'job', id: '2', projectId: 'z' }]);
  });
});
