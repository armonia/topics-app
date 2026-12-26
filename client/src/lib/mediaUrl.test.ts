/** @covers MEDIA-05 */
import { describe, expect, test } from 'bun:test';
import { getMediaDownloadUrl, getMediaUrl, getPreviewUrl } from './apiChat';

describe('MEDIA-05: a stopped clip shows its first frame', () => {
  test('every address of a clip carries the fragment WebKit needs', () => {
    expect(getMediaUrl('/m/a.mp4').endsWith('path=%2Fm%2Fa.mp4#t=0.001')).toBe(true);
    expect(getMediaUrl('/uploads/a.webm').endsWith('/uploads/a.webm#t=0.001')).toBe(true);
    expect(getPreviewUrl('/m/a.mov').endsWith('/preview/m/a.mov#t=0.001')).toBe(true);
  });

  test('images, sounds and downloads keep their plain address', () => {
    expect(getMediaUrl('/m/a.png')).not.toContain('#');
    expect(getMediaUrl('/m/a.mp3')).not.toContain('#');
    expect(getMediaDownloadUrl('/m/a.mp4').endsWith('path=%2Fm%2Fa.mp4&raw=1')).toBe(true);
  });

  test('a clip of the web is its own address, and its download keeps the signature whole', () => {
    expect(getMediaUrl('https://example.com/a.mp4')).toBe('https://example.com/a.mp4#t=0.001');
    expect(getMediaDownloadUrl('https://example.com/a.mp4?sig=1')).toBe('https://example.com/a.mp4?sig=1');
  });
});
