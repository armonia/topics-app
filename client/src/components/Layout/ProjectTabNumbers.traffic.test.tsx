/**
 * Twenty-eight project tabs, their windows never opened, ask the server nothing
 * about git, processes or pauses: not at mount and not when the autofetch is due.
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
    return new Response('{"projects":[]}', { headers: { 'content-type': 'application/json' } });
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
  expect(asked.filter((url) => /\/api\/(git|scripts|projects)\b/.test(url))).toEqual([]);
});
