/**
 * The banner of a window over every combination of the switches there were
 * before the notice preferences, against the old rule written out. The same
 * cases passed on the commit before them.
 *
 * @covers NOTIF-ROUTE-01
 */
import { expect, test } from 'bun:test';
import { announceBannerOf, createAnnounceLedger } from './announceBanner';

const BOTH = [false, true];
/** What a server says of a person who never chose anything; `undefined` is a server from before. */
const ROUTES = [undefined, { mac: true, phone: true, sound: { id: 'classic', volume: 50, repeat: 1 } }];

test('with nothing chosen, a banner is drawn exactly when it was', () => {
  let cases = 0;
  for (const route of ROUTES) for (const device of ['mac', 'phone'] as const) for (const notificationsEnabled of BOTH) for (const notifyEvenWhenFocused of BOTH)
    for (const pushSubscribed of BOTH) for (const bornSeen of BOTH) for (const live of BOTH) for (const announced of BOTH) {
      const frame = {
        type: 'attention:updated', live, bornSeen, row: { subject: 'topic:t', epoch: 1 },
        ...(announced ? { announce: { title: 'T', body: 'B', tag: 'topic:t', url: '/', route } } : {}),
      };
      const expected = live && announced && notificationsEnabled && (bornSeen ? notifyEvenWhenFocused : !pushSubscribed);
      const banner = announceBannerOf(frame, { notificationsEnabled, notifyEvenWhenFocused, pushSubscribed, device }, createAnnounceLedger());
      expect(banner !== null).toBe(expected);
      cases++;
    }
  expect(cases).toBe(256);
});
