import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useT } from '../../hooks/useT';
import { MODAL_LAYER } from '../../lib/modalStyles';
import { useExitGhost } from '../../lib/exitGhost';

/**
 * ONE LIGHTBOX FOR EVERY IMAGE THE APP LETS YOU CLICK.
 *
 * It was born in the chat (`MessageContent`, a message's media) and stayed
 * there, so the other places where an image is shown small had each their own
 * answer to a click, and two of them had none: a screenshot attached to a
 * task in the floating composer did nothing when clicked, the same one in the
 * task's thread opened a workspace tab if the drawer happened to have one.
 * Reported on 03/09 (card 058ea722): "I attached to the task, and it does not
 * show me the preview when I click on it. It should be consistent across all
 * the AI inputs". So the lightbox is a shared component, and `ZoomableImage`
 * is the one thumbnail that opens it: the chat composer, the task composer,
 * the task drawer's own composer and its thread all draw that.
 *
 * Pinch, drag and double-tap zoom are what the chat had; nothing was removed.
 */
export function ImageLightbox({ src, alt, onClose, gallery }: {
  src: string;
  alt: string;
  onClose: () => void;
  /**
   * The picture is one of several looked at together: it fills the screen, and
   * arrows, arrow keys and a sideways swipe move to the others.
   */
  gallery?: { index: number; total: number; onChange: (index: number) => void };
}) {
  // Escape closes. It did not: the only ways out were the x and a click on
  // the veil, and worse, Escape fell through to the global handler and
  // INTERRUPTED the AI turn behind the image (the lightbox carried no modal
  // marker, so `hasOpenModalSurface` could not see it). `role="dialog"` below
  // makes it visible to that gate.
  const panelRef = useRef<HTMLDivElement>(null);
  const tr = useT();
  // Opened from a row of the bell, a gallery is part of that popover: it stays open behind.
  useModalDialog({ onClose, panelRef, shelterRef: gallery ? panelRef : undefined });
  // The veil fades in on `modal-backdrop-enter` and the whole lightbox fades
  // out as an inert copy on close (lib/exitGhost, MOTION-04).
  useExitGhost(panelRef, true, 'modal');
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const lastTouchDist = useRef<number | null>(null);
  const lastTouchMid = useRef<{ x: number; y: number } | null>(null);
  const isDragging = useRef(false);
  const lastSingleTouch = useRef<{ x: number; y: number } | null>(null);
  const swipeStart = useRef<number | null>(null);
  const mouse = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);

  const resetZoom = () => { setScale(1); setOffset({ x: 0, y: 0 }); };
  const go = (delta: number) => {
    const next = (gallery?.index ?? 0) + delta;
    if (!gallery || next < 0 || next >= gallery.total) return;
    resetZoom();
    setRatio(null);
    gallery.onChange(next);
  };

  const getTouchDist = (t: React.TouchList) =>
    Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  const handleTouchStart = (e: React.TouchEvent) => {
    swipeStart.current = e.touches.length === 1 && scale === 1 ? e.touches[0].clientX : null;
    if (e.touches.length === 2) {
      lastTouchDist.current = getTouchDist(e.touches);
      lastTouchMid.current = {
        x: (e.touches[0].clientX + e.touches[1].clientX) / 2,
        y: (e.touches[0].clientY + e.touches[1].clientY) / 2,
      };
    } else if (e.touches.length === 1 && scale > 1) {
      isDragging.current = true;
      lastSingleTouch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    e.stopPropagation();
    if (e.touches.length === 2 && lastTouchDist.current !== null) {
      const newDist = getTouchDist(e.touches);
      const ratio = newDist / lastTouchDist.current;
      setScale(s => Math.min(Math.max(s * ratio, 1), 5));
      lastTouchDist.current = newDist;
    } else if (e.touches.length === 1 && isDragging.current && lastSingleTouch.current) {
      const dx = e.touches[0].clientX - lastSingleTouch.current.x;
      const dy = e.touches[0].clientY - lastSingleTouch.current.y;
      setOffset(o => ({ x: o.x + dx, y: o.y + dy }));
      lastSingleTouch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const end = e.changedTouches[0]?.clientX;
    if (swipeStart.current !== null && end !== undefined && Math.abs(end - swipeStart.current) >= 48) go(end < swipeStart.current ? 1 : -1);
    swipeStart.current = null;
    lastTouchDist.current = null;
    lastTouchMid.current = null;
    isDragging.current = false;
    lastSingleTouch.current = null;
    if (scale < 1.05) resetZoom();
  };

  const handleBackdropClick = () => {
    if (scale > 1) resetZoom();
    else onClose();
  };

  // A click on the picture zooms in and out; a mouse drag pans it, and the
  // click that ends the drag is not a zoom.
  const handleImageClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const dragged = mouse.current?.moved;
    mouse.current = null;
    if (dragged) return;
    if (scale > 1) resetZoom();
    else setScale(2.5);
  };
  const handleMouseMove = (e: React.MouseEvent) => {
    const from = mouse.current;
    if (!from || e.buttons !== 1 || scale === 1) return;
    const dx = e.clientX - from.x;
    const dy = e.clientY - from.y;
    if (!from.moved && Math.hypot(dx, dy) < 4) return;
    mouse.current = { x: e.clientX, y: e.clientY, moved: true };
    setOffset((o) => ({ x: o.x + dx, y: o.y + dy }));
  };
  const handleWheel = (e: React.WheelEvent) => {
    const next = Math.min(Math.max(scale * Math.exp(-e.deltaY / 300), 1), 5);
    if (next < 1.05) resetZoom();
    else setScale(next);
  };
  // On the window: the arrow just pressed leaves the page at the last picture and takes the focus with it.
  useEffect(() => {
    if (!gallery) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      go(e.key === 'ArrowRight' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  const arrow = 'absolute top-1/2 -translate-y-1/2 text-white bg-black/50 hover:bg-black/75 rounded-full w-11 h-11 flex items-center justify-center';

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt || tr('lightbox.image')}
      data-testid="image-lightbox"
      // `MODAL_LAYER` and not `z-[9999]`: 9999 is not "above the popovers",
      // it is the SAME plane (Z_POPOVER / Z_CONTEXT_MENU). At equal z the DOM
      // order decides, and both are portals on `<body>`: the lightbox sat on
      // top by luck, not by contract. The constant puts it at 10000, where
      // modals are by definition.
      className={`fixed inset-0 bg-black/90 ${MODAL_LAYER} flex items-center justify-center overflow-hidden modal-backdrop-enter`}
      style={{ touchAction: 'none' }}
      onClick={handleBackdropClick}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onWheel={handleWheel}
    >
      <img
        src={src}
        alt={alt}
        className="max-w-full max-h-full object-contain rounded-lg select-none"
        style={{ ...(gallery && ratio ? { width: `min(100vw, ${100 * ratio}dvh)` } : {}), transform: `scale(${scale}) translate(${offset.x / scale}px, ${offset.y / scale}px)`, transformOrigin: 'center', transition: scale === 1 ? 'transform 0.2s' : 'none', cursor: scale > 1 ? 'grab' : 'zoom-in' }}
        onLoad={(e) => { const { naturalWidth, naturalHeight } = e.currentTarget; if (naturalHeight > 0) setRatio(naturalWidth / naturalHeight); }}
        onMouseDown={(e) => { mouse.current = { x: e.clientX, y: e.clientY, moved: false }; }}
        onMouseMove={handleMouseMove}
        onClick={handleImageClick}
        draggable={false}
      />
      {gallery && gallery.total > 1 && (
        <>
          {gallery.index > 0 && (
            <button type="button" data-testid="lightbox-prev" className={`${arrow} left-3`} aria-label={tr('lightbox.prev')} onClick={(e) => { e.stopPropagation(); go(-1); }}><ChevronLeft className="w-6 h-6" aria-hidden="true" /></button>
          )}
          {gallery.index < gallery.total - 1 && (
            <button type="button" data-testid="lightbox-next" className={`${arrow} right-3`} aria-label={tr('lightbox.next')} onClick={(e) => { e.stopPropagation(); go(1); }}><ChevronRight className="w-6 h-6" aria-hidden="true" /></button>
          )}
          <span data-testid="lightbox-counter" className="absolute left-4 top-4 rounded-full bg-black/50 px-3 py-1 text-compact text-white tabular-nums">{tr('questionsDeck.counter', { n: gallery.index + 1, total: gallery.total })}</span>
        </>
      )}
      <button
        data-testid="lightbox-close"
        className="absolute top-4 right-4 text-white bg-black/50 rounded-full w-10 h-10 flex items-center justify-center"
        onClick={(e) => { e.stopPropagation(); onClose(); }}
        aria-label={tr('lightbox.close')}
      ><X className="w-5 h-5" aria-hidden="true" /></button>
      {scale > 1 && (
        <button
          className="absolute bottom-8 left-1/2 -translate-x-1/2 text-white text-compact leading-4 bg-black/50 rounded-full px-3 py-1"
          onClick={(e) => { e.stopPropagation(); resetZoom(); }}
        >{tr('lightbox.resetZoom')}</button>
      )}
    </div>,
    document.body
  );
}


/**
 * A small image that opens big on click. The thumbnail keeps whatever box its
 * host gives it (`className`); the click is the only thing added, plus the
 * cursor and the keyboard path that say it is one.
 */
export function ZoomableImage({ src, alt, className = '', title, testId }: {
  src: string;
  alt: string;
  className?: string;
  title?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <img
        data-testid={testId}
        src={src}
        alt={alt}
        title={title}
        loading="lazy"
        draggable={false}
        role="button"
        tabIndex={0}
        className={`cursor-zoom-in transition-opacity hover:opacity-90 ${className}`}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(true); } }}
      />
      {open && <ImageLightbox src={src} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}
