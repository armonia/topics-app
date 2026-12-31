/**
 * THE CAPPED RESUME NOTICE LANDS IN A PANE THAT IS ALREADY OPEN.
 *
 * Past the resend ceiling the resume sweep writes its notice and starts
 * nothing: the `message:new` it sends is the only way that row reaches a window
 * holding the chat. The server side (both windows get the frame, once) is
 * `tests/integration/resume-sweep-frames.test.ts`; here the frame goes through
 * the real `useChat` and `usePanelLifecycle`.
 *
 * @covers RESUME-02
 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { chat, mountBoth, restoreGlobals, settle, setUp, tearDown } from '../test/chatPaneHarness';

beforeEach(setUp);
afterEach(tearDown);
afterAll(restoreGlobals);

const NOTICE = '⚠️ Ripresa automatica sospesa: ho ripreso questo turno da capo 4 volte.';

test('the capped notice is drawn as it arrives, with its error block, once', async () => {
  const app = mountBoth();
  const frame = {
    type: 'message:new', topicId: chat.topic.id, sessionKey: chat.sk, role: 'assistant',
    messageId: 'row-capped', content: NOTICE, preview: NOTICE.slice(0, 100), blocks: [{ kind: 'error', text: NOTICE }],
  };
  app.ws(frame);
  app.ws(frame);
  await settle();
  app.rerender();

  expect(app.rows()).toEqual([{ id: 'row-capped', role: 'assistant', content: NOTICE }]);
  // The block is what draws it as a notice with Retry, not as an answer.
  expect(app.chat().getSessionMessages(chat.sk)[0]?.blocks).toEqual([{ kind: 'error', text: NOTICE }]);
  app.unmount();
});
