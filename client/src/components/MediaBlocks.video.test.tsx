/**
 * A video in a message is a player that never starts by itself and keeps its
 * sound, with the download still there.
 *
 * @covers CHAT-MEDIA-VIDEO-01
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MediaRenderer } from './MediaBlocks';

const draw = (path: string) => renderToStaticMarkup(createElement(MediaRenderer, { path }));

describe('MediaRenderer on a video', () => {
  for (const ext of ['mp4', 'mov', 'webm', 'MP4']) {
    test(`.${ext} is a stopped player with controls and a download link`, () => {
      const html = draw(`/tmp/clip.${ext}`);
      const video = html.match(/<video[^>]*>/)?.[0] ?? '';
      expect(video).toContain('controls');
      expect(video).toContain('preload="metadata"');
      expect(video).not.toMatch(/autoplay|muted/i);
      expect(html).toContain(`download="clip.${ext}"`);
    });
  }

  test('a voice message recorded as webm stays a voice player', () => {
    const html = renderToStaticMarkup(createElement(MediaRenderer, { path: '/tmp/voice.webm', isVoice: true }));
    expect(html).not.toContain('<video');
    expect(html).toContain('voice-player');
  });
});
