/**
 * Twenty-eight project tabs, their windows never opened, start no git or
 * process poll: at most one read of each list the server already holds, for all
 * of them together, and nothing when the autofetch is due.
 *
 * @covers LAYOUT-TABS-02
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { mount } from '../../test/reactHarness';
import { ProjectTabNumbers } from './ProjectTabNumbers';

const realFetch = globalThis.fetch;
const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  jest.useFakeTimers();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input instanceof Request ? input.url : input));
    return new Response('{"projects":[],"scripts":[]}', { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

test('28 project tabs add no git fetch, status read or process poll', async () => {
  const tabs = mount(
    <>
      {Array.from({ length: 28 }, (_, i) => (
        <ProjectTabNumbers key={i} paneId={`p${i}`} projectPath={`/srv/demo-${i < 22 ? 0 : i}`} roomPx={0} onWant={() => {}} onActivate={() => {}} />
      ))}
    </>,
  );
  // Past two rounds of the 3 minute autofetch.
  jest.advanceTimersByTime(7 * 60_000);
  await Promise.resolve();
  tabs.unmount();
  const reads = asked.filter((url) => /\/api\/(git|scripts|projects)\b/.test(url));
  const held = [/\/api\/git\/known$/, /\/api\/scripts$/];
  expect(reads.filter((url) => !held.some((list) => list.test(url)))).toEqual([]);
  for (const list of held) expect(reads.filter((url) => list.test(url)).length).toBeLessThanOrEqual(1);
});
