/** @covers PERSON-SIG-16 */
import { describe, expect, test } from 'bun:test';
import { agentJobsStartAlone, withAgentJobs } from './agentJobsSetting';

describe('the agentJobs key of scheduledDelivery', () => {
  test('off until it says auto: empty, unreadable and unknown values wait for the person', () => {
    for (const raw of [null, '', 'not json', '[]', '{}', '{"agentJobs":"ask"}', '{"agentJobs":true}']) expect(agentJobsStartAlone(raw)).toBe(false);
    expect(agentJobsStartAlone('{"agentJobs":"auto"}')).toBe(true);
  });

  test('switching it keeps every other key', () => {
    const rest = { adapter: { argv: ['/abs/send', '{chat}'], env: { A: 'b' } }, owner: { channel: 'c', chat: 'r', thread: '' }, digest: { hours: [9] }, unknown: 1 };
    const on = withAgentJobs(JSON.stringify(rest), true);
    expect(JSON.parse(on)).toEqual({ ...rest, agentJobs: 'auto' });
    expect(JSON.parse(withAgentJobs(on, false))).toEqual({ ...rest, agentJobs: 'ask' });
    expect(JSON.parse(withAgentJobs(null, true))).toEqual({ agentJobs: 'auto' });
  });
});
