/**
 * The projects the new-tab field offers.
 *
 * @covers NEWTAB-ARC-02
 */
import { describe, expect, it } from 'bun:test';
import { newTabProjectPaths } from './newTabProjects';

const rootOf = (path: string) => (path.startsWith('/wt/acme/') ? '/p/acme' : path);
const base = { own: undefined, workspace: [], windows: [], chats: [], rootOf, isHidden: () => false };

describe('newTabProjectPaths', () => {
  it('offers the project once, never the worktree a chat works in', () => {
    const chats = [
      { projectPath: '/p/beta', updatedAt: '2026-12-02' },
      { projectPath: '/p/acme', updatedAt: '2026-12-01' },
      { projectPath: '/wt/acme/fix', updatedAt: '2026-12-03' },
    ];
    // The work in the worktree is work on the project: it brings it to the top.
    expect(newTabProjectPaths({ ...base, workspace: ['/wt/acme/old'], windows: ['/p/acme'], chats })).toEqual(['/p/acme', '/p/beta']);
  });

  it('puts the project of the tab first, hidden or not, and leaves out the hidden ones', () => {
    const chats = [{ projectPath: '/task/1', updatedAt: '2026-12-05' }, { projectPath: '/p/beta', updatedAt: '2026-12-02' }];
    const isHidden = (path: string) => path.startsWith('/task/');
    expect(newTabProjectPaths({ ...base, chats, isHidden })).toEqual(['/p/beta']);
    expect(newTabProjectPaths({ ...base, own: '/task/1', chats, isHidden })).toEqual(['/task/1', '/p/beta']);
  });
});
