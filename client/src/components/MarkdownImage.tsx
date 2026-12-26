/**
 * An image written in markdown (`![alt](src)`), on every surface that renders
 * it: the chat, the board (comments, descriptions, plans), the `.md` preview.
 *
 * It is a default of `ChatMarkdown`, like the links: the board passes no
 * components of its own, and its images were bare relative `<img>`s.
 */
import { useContext } from 'react';
import { serverHttpBase } from '../lib/shell/net';
import { isVideoPath, localClipPath, pathOfHref } from '../../../shared/media-kind';
import { MediaRenderer } from './MediaBlocks';
import { ZoomableImage } from './Shared/ImageLightbox';
import { MarkdownBaseDirContext, MarkdownImageResolverContext } from './markdownImageContext';

const IMAGE_CLASS = 'max-w-full max-h-80 rounded-lg my-1';

export function MarkdownImage({ src, alt }: { src?: unknown; alt?: string }) {
  const baseDir = useContext(MarkdownBaseDirContext);
  const resolveImage = useContext(MarkdownImageResolverContext);
  if (!src || typeof src !== 'string') return null;

  // Pass-through for data/blob/http(s): no rewriting, no MediaRenderer.
  if (/^(data|blob|https?):/i.test(src)) {
    if (/^http/i.test(src) && isVideoPath(src)) return <MediaRenderer path={src} />;
    return <img src={src} alt={alt || ''} className={IMAGE_CLASS} loading="lazy" />;
  }

  if (resolveImage) {
    const url = resolveImage(src);
    return url
      ? <img src={url} alt={alt || ''} className={IMAGE_CLASS} loading="lazy" />
      : <span className="text-app-text-muted">{alt || ''}</span>;
  }

  // Normalize upload paths (handle both /uploads/x.png and topics-app/uploads/x.png)
  let normalizedSrc = src;
  if (src.includes('uploads/') && !src.startsWith('/') && !src.startsWith('http')) {
    normalizedSrc = '/uploads/' + src.split('uploads/').pop();
  }

  // Resolve relative srcs against the active markdown file's directory (MD preview).
  if (baseDir && !normalizedSrc.startsWith('/')) {
    try {
      normalizedSrc = new URL(normalizedSrc, 'file://' + baseDir + '/').pathname;
    } catch {
      // Leave normalizedSrc unchanged on malformed URL input.
    }
  }

  const path = localClipPath(normalizedSrc) ?? pathOfHref(normalizedSrc);
  if (isVideoPath(path) || /^\/(uploads|Users|tmp)\//.test(path)) return <MediaRenderer path={path} />;
  // Any other rooted path is a route of the data server (`/media/…`, `/api/media?path=…`).
  // Relative, it resolves against `tauri://localhost` in the desktop shell, where nothing
  // answers. Not through `getMediaUrl`: it takes DISK paths, and `/media/…` is one on Linux.
  if (/^\/(?!\/)/.test(normalizedSrc)) {
    return <ZoomableImage src={serverHttpBase() + normalizedSrc} alt={alt || ''} testId="markdown-image" className={IMAGE_CLASS} />;
  }
  return <img src={normalizedSrc} alt={alt || ''} className={IMAGE_CLASS} loading="lazy" />;
}
