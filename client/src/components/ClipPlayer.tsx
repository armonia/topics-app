/**
 * The player of a clip in a message, loaded when a message has one: stopped,
 * muted, on its first frame (the `src` comes from `getMediaUrl`), and played in
 * place on a phone. Its box is its parent's.
 */
import { useEffect, useRef } from 'react';
import { releaseAudio } from '../lib/releaseAudio';

interface Props {
  src: string;
  name: string;
  /** The file loaded and has no picture to show. */
  onNoPicture: () => void;
  onFail: () => void;
}

export default function ClipPlayer({ src, name, onNoPicture, onFail }: Props) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    // Here and not in the markup: an element starts loading before React commits
    // it, and an error that comes that early reaches no handler.
    if (el) el.src = src;
    return () => releaseAudio(el);
  }, [src]);
  // An engine with no VP9 (some iPhones) reads the size of the file, then waits
  // for a frame forever and never says so: ask the file which codec it holds.
  useEffect(() => {
    if (!/\.webm$/i.test(name) || ref.current?.canPlayType('video/webm; codecs="vp9"')) return;
    fetch(src, { headers: { Range: 'bytes=0-4095' } })
      .then((r) => r.text())
      .then((head) => { if (head.includes('V_VP9')) onFail(); })
      .catch(() => { /* a clip of another origin: the player is what there is */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `onFail` is new at every render of the parent and only sets a state: asking once per file is the point
  }, [src, name]);
  return (
    <video
      ref={ref}
      data-testid="media-video"
      aria-label={name}
      controls
      muted
      playsInline
      preload="metadata"
      className="block h-full w-full object-contain"
      onLoadedMetadata={(e) => { if (!e.currentTarget.videoWidth) onNoPicture(); }}
      onError={onFail}
    />
  );
}
