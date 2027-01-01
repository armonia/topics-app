/** Which message «Answer» leads to when a permission stops the agent. @covers CHAT-WORK-02 */
import { expect, test } from 'bun:test';
import type { ChatMessage } from '../../types';
import { permissionMessageId } from './goToPermission';

const tool = (status: string) => ({ id: 't', name: 'x', args: {}, status });
const message = (id: string, over: object) => ({ id, role: 'assistant', content: '', ...over }) as unknown as ChatMessage;

test('the message of the permission is found in its blocks or in its tool calls, and a decided one is not', () => {
  const asked = message('a', { blocks: [{ kind: 'text', text: 'x' }, { kind: 'tool', toolCall: tool('awaiting_permission') }] });
  const old = message('b', { toolCalls: [tool('awaiting_permission')] });
  expect(permissionMessageId([asked, message('c', { toolCalls: [tool('success')] })])).toBe('a');
  expect(permissionMessageId([asked, old])).toBe('b');
  expect(permissionMessageId([message('d', { toolCalls: [tool('waiting_for_input')] })])).toBeNull();
  expect(permissionMessageId(undefined)).toBeNull();
});
