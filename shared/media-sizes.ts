/**
 * The size of each picture and clip a message draws, as it travels with the message
 * (`mediaSizes` on a history row, a `message:new` and a `message:media`
 * frame). Written by the server (`server/lib/media-size.ts`), read by the
 * client to give the picture its box before its bytes
 * (`client/src/components/Chat/mediaBox.ts`). CHAT-MEDIA-BOX-01,
 * MEDIA-06.
 */

/** `[width, height]` in CSS pixels, as the browser will lay the picture out. `[0, 0]` on a clip: it has sound and no picture. */
export type MediaSize = [number, number];

/** By the path the client looks the picture up with. */
export type MediaSizes = Record<string, MediaSize>;
