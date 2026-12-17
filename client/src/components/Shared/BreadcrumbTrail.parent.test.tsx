/**
 * A sub-topic's header names its parent as a button before its own title.
 *
 * @covers LAYOUT-USAB-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { parentCrumb } from '../../lib/projectHeaderTitle';
import { BreadcrumbTrail } from './BreadcrumbTrail';

const topics = {
  a: { name: 'Parent topic', parentId: null },
  b: { name: 'Child topic', parentId: 'a' },
  c: { name: 'Orphan', parentId: 'gone' },
};

describe('parentCrumb', () => {
  test('a child names its parent', () => expect(parentCrumb(topics, 'b')).toEqual({ id: 'a', name: 'Parent topic' }));
  test('a root and an unloaded parent give no crumb', () => {
    expect(parentCrumb(topics, 'a')).toBeNull();
    expect(parentCrumb(topics, 'c')).toBeNull();
  });
  test('the parent segment renders as a button leading into the title', () => {
    const html = renderToStaticMarkup(
      <BreadcrumbTrail items={[{ key: 'a', label: 'Parent topic', onSelect: () => {} }]} trailingSeparator testId="parent-breadcrumb" />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('Parent topic');
    expect(html).toContain('breadcrumb-separator');
  });
});
