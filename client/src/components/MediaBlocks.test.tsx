/**
 * What a media of a message is drawn as, before anything loads.
 * @covers MEDIA-06
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageContent } from './MessageContent';
import { MediaSizesContext, clipBoxStyle, type MediaSizes } from './Chat/mediaBox';

const render = (content: string, sizes?: MediaSizes, role: 'user' | 'assistant' = 'assistant') =>
  renderToStaticMarkup(createElement(MediaSizesContext.Provider, { value: sizes },
    createElement(MessageContent, { content, role, sessionKey: 'topic:x', messageId: 'm-1' })));

const BOX = 'width:calc(60vh * 1280 / 720);aspect-ratio:1280 / 720';

describe('a clip of a message', () => {
  test('attached, linked or written as an image: the box of a player, neither a sound nor a file to download', () => {
    for (const [content, path] of [
      ['Here.\nMEDIA:/m/a.webm', '/m/a.webm'],
      ['[Attached file: /m/a.mp4]', '/m/a.mp4'],
      ['Look at [the clip](/m/a.mov) now', '/m/a.mov'],
      ['![clip](/m/a.mp4)', '/m/a.mp4'],
      ['![clip](uploads/a.webm)', '/uploads/a.webm'],
    ] as const) {
      const html = render(content, { [path]: [1280, 720] });
      expect(html, content).toContain(BOX);
      expect(html, content).toContain('<video');
      expect(html, content).not.toMatch(/<audio|<img| muted=| autoplay=/i);
    }
  });

  test('a link keeps its words in the sentence', () => {
    expect(render('Look at [the clip](/m/a.mp4) now', { '/m/a.mp4': [1280, 720] })).toMatch(/Look at the clip<span data-testid="media-video"[^>]*><span[^>]*aspect-ratio/);
  });

  test('a webm with no picture is a sound, by the word of the server', () => {
    const html = render('MEDIA:/m/note.webm', { '/m/note.webm': [0, 0] });
    expect(html).toContain('data-testid="media-audio"');
    expect(html).not.toContain('aspect-ratio');
  });

  test('a voice message stays a voice message', () => {
    expect(render('[Voice message: /m/note.webm]')).toContain('data-testid="voice-player"');
  });

  test('no size: a 16:9 player at once, and the file to save under it', () => {
    const html = render('MEDIA:/m/a.mp4');
    expect(html).toContain('width:calc(60vh * 16 / 9)');
    expect(html).toContain('<video');
    expect(html).toContain('download="a.mp4"');
  });

  test('a clip of the web written as an image is a player at once: nobody can ask that site about it', () => {
    expect(render('![clip](https://example.com/a.mp4)')).toContain('width:calc(60vh * 16 / 9)');
  });

  test('a link to a clip of the web stays a link', () => {
    expect(render('[clip](https://example.com/a.mp4)')).toContain('<a href="https://example.com/a.mp4"');
  });
});

test('the box of a clip: the column wide, 60vh tall at most, 16:9 without a size', () => {
  expect(clipBoxStyle([1080, 1920])).toEqual({ width: 'calc(60vh * 1080 / 1920)', aspectRatio: '1080 / 1920' });
  expect(clipBoxStyle(undefined)).toEqual({ width: 'calc(60vh * 16 / 9)', aspectRatio: '16 / 9' });
});
