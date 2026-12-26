/**
 * The background notice is a service line on every surface: it is not the
 * chat's last word, it raises no banner, and a card's session draws it instead
 * of an empty «session details» row (second review of 25/09).
 * @covers MONITOR-02
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { backgroundNoticeOf, lastConversationMessage, type BackgroundNoticeBlock } from './machineRow';
import { t } from '../../lib/i18n';
import { BackgroundNoticeLine } from './BackgroundNoticeLine';
import { MachineStopLine } from './MachineStopLine';
import { machineStopOf } from './machineRow';
import { taskSessionSegments } from '../Board/taskSessionPresentation';
import { announceBannerOf, createAnnounceLedger } from '../../lib/notify/announceBanner';
import type { ChatMessage } from '../../types';

const text = 'Background work closed with a turn that was stuck: sleep 600.';
const notice = {
  id: 'n1', role: 'assistant', content: '', timestamp: '2026-09-25T10:00:00.000Z',
  blocks: [{ kind: 'background-notice', event: 'closed', tasks: ['sleep 600'], why: 'stuck-turn', text }],
} as unknown as ChatMessage;
const person = { id: 'u1', role: 'user', content: 'continua', timestamp: '2026-09-25T09:59:00.000Z' } as ChatMessage;

describe('the background notice as a service line', () => {
  test('the chat\'s last word is the message before it, so an unanswered message still shows as one', () => {
    expect(lastConversationMessage([person, notice])).toBe(person);
    expect(lastConversationMessage([notice])).toBeUndefined();
  });

  test('a machine stop that closed the work is ONE row: the last word, drawn as one line with both', () => {
    const envelope = { ...person, blocks: [{ kind: 'dispatched-envelope' }] } as unknown as ChatMessage;
    const stop = {
      ...notice, id: 's1',
      blocks: [{ kind: 'machine-stop', cause: 'stall', text: 'Stopped' }, ...(notice.blocks ?? [])],
    } as unknown as ChatMessage;
    // It answers the envelope: no Retry for it.
    expect(lastConversationMessage([envelope, stop])).toBe(stop);
    const html = renderToStaticMarkup(<MachineStopLine cause={machineStopOf(stop.blocks)!} closed={backgroundNoticeOf(stop.blocks)} />);
    expect(html.match(/data-testid="machine-stop-row"/g)?.length).toBe(1);
    expect(html).toContain('data-cause="stall"');
    expect(html).toContain('sleep 600');
  });

  test('it raises no OS banner: a message is never an announce (ATTN-11)', () => {
    // The banners come from the server's announces only (notifications-redesign):
    // a message that carries the notice, with the window hidden, rings nothing.
    const frame = { type: 'message:new', topicId: 't', role: 'assistant', content: '', blocks: notice.blocks };
    const on = { notificationsEnabled: true, notifyEvenWhenFocused: true, pushSubscribed: false, device: 'mac' as const };
    expect(announceBannerOf(frame, on, createAnnounceLedger())).toBeNull();
  });

  test('a card\'s session keeps it in view, not folded into an empty details row', () => {
    expect(taskSessionSegments(notice).map((s) => s.folded)).toEqual([false]);
  });

  test('the line names the closed work and why', () => {
    const html = renderToStaticMarkup(<BackgroundNoticeLine notice={backgroundNoticeOf(notice.blocks)!} />);
    expect(html).toContain('data-background-notice="closed:stuck-turn"');
    expect(html).toContain('sleep 600');
    // A cron past its two hours has its own sentence: it fired all along, it was never silent.
    const cron = renderToStaticMarkup(<BackgroundNoticeLine notice={{ kind: 'background-notice', event: 'closed', tasks: ['Every 30 minutes (cron)'], why: 'silent', cron: true, text }} />);
    expect(cron).toContain(`${t('background.notice.closedCronCap', 'it', { tasks: 'Every 30 minutes (cron)' })}</span>`);
  });

  test('a reason newer than this client is said with the server\'s own sentence, not a render that throws', () => {
    // The server reloads on a land, public/ only on a deploy, and a window lives for days.
    const later = { kind: 'background-notice', event: 'closed', tasks: ['sleep 600'], why: 'a-later-reason', text } as unknown as BackgroundNoticeBlock;
    expect(renderToStaticMarkup(<BackgroundNoticeLine notice={later} />)).toContain(`${text}</span>`);
  });
});
