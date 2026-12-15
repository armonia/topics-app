/**
 * What an agent writes into a chat is markdown, and it is drawn as markdown:
 * a message another session sent (`agent-message` mark), a steer an agent
 * wrote, and the text a sub-agent reports at the end of its turn.
 *
 * @covers CHAT-AGENTMSG-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageContent } from '../MessageContent';
import { SubAgentResultView } from './SubAgentResultCard';

const MD = 'Done:\n\n- **first** step\n- second step';

describe('a message written by an agent', () => {
  test('a user row marked as an agent\'s renders its markdown', () => {
    const html = renderToStaticMarkup(<MessageContent role="user" content={MD} blocks={[{ kind: 'agent-message' }]} />);
    expect(html).toContain('data-testid="agent-message"');
    expect(html).toContain('<li>');
    expect(html).toContain('<strong>first</strong>');
  });

  test('a steer an agent wrote renders its markdown too', () => {
    const html = renderToStaticMarkup(<MessageContent role="user" content={MD} blocks={[{ kind: 'steered', byAgent: true }]} />);
    expect(html).toContain('<li>');
  });

  test('the person\'s own words stay as they were typed', () => {
    const html = renderToStaticMarkup(<MessageContent role="user" content={MD} />);
    expect(html).not.toContain('agent-message');
    expect(html).not.toContain('<li>');
    expect(html).toContain('**first**');
  });

  test('a sub-agent\'s reported text renders its markdown', () => {
    const html = renderToStaticMarkup(
      <SubAgentResultView card={{ agentId: 'a1', name: 'Scout', status: 'completed', turn: 1, text: MD } as never} />,
    );
    expect(html).toContain('<li>');
    expect(html).toContain('<strong>first</strong>');
  });
});
