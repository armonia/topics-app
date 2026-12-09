# Phone: wrapping title, content that fades under the chrome, home without a top row

Asked by Attilio on 09/12 with a screenshot of the Claude iOS app (Code view) as the reference: header and composer float as pills with no slab, and the transcript fades under both.

- The surface's name used as a title wraps to two lines, then ellipsis (phone header, desktop cell title tab), without growing the row (`TITLE_WRAP`).
- Lists that scroll under the chrome carry an eased gradient mask (`.edge-fade` and the three scrollers that already go under chrome), hidden under the header and the bottom buttons; the pane row on the phone loses its opaque slab. A/B on the same build, mask on vs off: p95 frame 16.8 ms both.
- The phone home loses its top row: the Topics menu and the bell move to the head of the Profile pane, the load dot to the Profile door, the inbox sheet stays mounted for `OPEN_INBOX_EVENT`. Desktop unchanged.

Specs: MOBILE-CHROME-07 rewritten, MOBILE-CHROME-13 added (`openspec/specs/mobile-chrome/spec.md`).
