import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useActiveLocale, useT } from '../hooks/useT';
import { CircleSlash, Download, Music, X } from 'lucide-react';
import { getFileIconDef } from '../lib/fileIcons';
import { getMediaDownloadUrl, getMediaUrl } from '../lib/api';
import { isImagePath, isVideoPath } from '../lib/mediaKind';
import { openLink } from '../lib/openLink';
import { basename } from '../lib/path-utils';
import { releaseAudio } from '../lib/releaseAudio';
import ClipPlayer from './ClipPlayer';
import { ImageLightbox, ZoomableImage } from './Shared/ImageLightbox';
import { MediaSizesContext, clipBoxStyle, useMediaBox } from './Chat/mediaBox';

const AUDIO_RE = /\.(ogg|mp3|wav|m4a|aac|opus)$/i;

function getExtension(path: string): string {
  return /\.([a-zA-Z0-9]+)$/.exec(path)?.[1] ?? '';
}

function getFileName(path: string): string {
  return basename(path) || path;
}

function FileIcon({ path }: { path: string }) {
  const def = getFileIconDef(getFileName(path));
  const I = def.icon;
  return <I size={24} style={{ color: def.color }} />;
}

/**
 * Whether the file is still there: `undefined` until the server answers (or for
 * good, with no network), `null` when it is. Gone is the date the standing
 * cleanup took it (410), or an empty string (404).
 */
function useGone(path: string, wanted = true): string | null | undefined {
  // Another site does not let this page read its answer: taken as there.
  const ask = wanted && !/^https?:/i.test(path);
  const [gone, setGone] = useState<string | null>();
  useEffect(() => {
    if (!ask) return;
    let live = true;
    // One byte, and never from the cache: a file served an hour ago may be gone now.
    fetch(getMediaDownloadUrl(path), { headers: { Range: 'bytes=0-0' }, cache: 'no-store' })
      .then((r) => (r.status === 410 || r.status === 404 ? r.headers.get('X-Media-Removed') ?? '' : null))
      .then((g) => { if (live) setGone(g); }, () => { /* no network: nothing to say about the file */ });
    return () => { live = false; };
  }, [path, ask]);
  return ask ? gone : null;
}

function MediaImage({ path }: { path: string }) {
  const [lightbox, setLightbox] = useState(false);
  const [error, setError] = useState(false);
  // Its box before the bytes, from the size the server sent (`Chat/mediaBox.ts`).
  const box = useMediaBox(path);
  const src = getMediaUrl(path);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const loaded = loadedSrc === src;
  // In its box and still without its bytes: the box reads as the place of a
  // picture (a neutral tint of the theme), and the curtain of the list does not
  // wait for it (`data-media-box`, `Chat/listPaintedAndWhole.ts`).
  const boxed = !!box && !loaded;

  if (error) return <MediaFile path={path} />;

  return (
    <>
      <img data-testid="media-image" src={src} alt={getFileName(path)} className={`max-w-full max-h-80 rounded-lg cursor-pointer hover:opacity-90 transition-opacity my-1${boxed ? ' bg-app-hover dark:bg-elevated' : ''}`} style={boxed ? box : undefined} data-media-box={boxed ? '' : undefined} onLoad={box ? () => setLoadedSrc(src) : undefined} onClick={() => setLightbox(true)} onError={() => setError(true)} loading="lazy" />
      {lightbox && <ImageLightbox src={src} alt={getFileName(path)} onClose={() => setLightbox(false)} />}
    </>
  );
}

function VoiceMessagePlayer({ path, isUserMessage }: { path: string; isUserMessage?: boolean }) {
  const tr = useT();
  const src = getMediaUrl(path);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [error, setError] = useState(false);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onMeta = () => { if (audio.duration && isFinite(audio.duration)) setDuration(audio.duration); };
    const onTime = () => {
      setCurrentTime(audio.currentTime);
      // Safari sometimes only reports duration after playback starts. Read the
      // current value via the functional updater (not the closed-over `duration`)
      // so this mount-once effect needn't depend on it / rebind listeners.
      if (audio.duration && isFinite(audio.duration)) {
        setDuration(prev => (prev === 0 ? audio.duration : prev));
      }
    };
    const onEnded = () => { setPlaying(false); setCurrentTime(0); };
    const onError = () => setError(true);
    if (audio.error) onError();
    audio.addEventListener('loadedmetadata', onMeta);
    audio.addEventListener('durationchange', onMeta);
    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    return () => {
      audio.removeEventListener('loadedmetadata', onMeta);
      audio.removeEventListener('durationchange', onMeta);
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      // Removing the listeners is not enough: a media element holding a loaded
      // source stays attached to its own audio renderer, which in WebKit is a
      // live thread in the WebContent process. With chats unmounting (residency
      // cap), every voice message played left one behind.
      // See lib/releaseAudio.ts for the measurement that led here.
      releaseAudio(audio);
    };
  }, []);

  if (error) return <MediaFile path={path} />;

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) { audio.pause(); setPlaying(false); }
    else { audio.play(); setPlaying(true); }
  };

  /** The one place the position is written, so the pointer and the keyboard
   *  cannot drift apart. Seconds, clamped to the track. */
  const seekTo = (seconds: number) => {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    audio.currentTime = Math.max(0, Math.min(seconds, duration));
    setCurrentTime(audio.currentTime);
  };

  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(pct * duration);
  };

  /* THE BAR WAS A `div` WITH AN `onClick`: no role, no tab stop, no key. To
   * anyone not holding a mouse the position of a voice message was not just
   * hard to change, it was not announced at all -- and the element still looked
   * clickable, so it read as broken rather than absent. `role="slider"` plus
   * these keys is the contract that name implies: five seconds per arrow, the
   * ends on Home/End. */
  const onBarKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!duration) return;
    const step = 5;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); seekTo(currentTime + step); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); seekTo(currentTime - step); }
    else if (e.key === 'Home') { e.preventDefault(); seekTo(0); }
    else if (e.key === 'End') { e.preventDefault(); seekTo(duration); }
  };

  const fmt = (s: number) => {
    if (!s || !isFinite(s)) return '0:00';
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, '0')}`;
  };

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <div data-testid="voice-player" className="flex items-center gap-2.5 py-1 min-w-45 max-w-65">
      <audio ref={audioRef} src={src} preload="auto" />
      {/* The button was an icon and nothing else: `toHaveAccessibleName` had
          nothing to read, and a screen reader announced «button». The name
          follows the STATE, because that is what pressing it will do. */}
      <button
        onClick={toggle}
        aria-label={tr(playing ? 'chat.voice.pause' : 'chat.voice.play')}
        data-testid="voice-player-toggle"
        className={`w-9 h-9 flex-shrink-0 flex items-center justify-center rounded-full transition-colors ${
          // The person's bubble is a grey of the theme, light in the light one, so
          // its player is drawn in the bubble's own ink (CONTRAST-01). A fixed
          // white was made for the blue bubble of before and read 1.2:1 on this.
          isUserMessage
            ? 'bg-app-text hover:bg-app-text/85 text-app-user-bubble'
            : 'bg-primary/15 hover:bg-primary/25 text-primary'
        }`}
      >
        {playing ? (
          <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><rect x="2" y="1" width="4" height="12" rx="1" /><rect x="8" y="1" width="4" height="12" rx="1" /></svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><path d="M3 1.5v11l9-5.5z" /></svg>
        )}
      </button>
      <div className="flex-1 flex flex-col gap-1 min-w-0">
        {/* `tap-expand-y`: the bar is 6px tall and spans the bubble's width, so
            the axis that is missing is the vertical one -- and it has room,
            since nothing else is stacked against it inside the player. */}
        <div
          // The two shares of ink keep 3:1 twice: the bar on the bubble, and what
          // was played on the bar.
          className={`tap-expand-y h-1.5 rounded-full cursor-pointer relative overflow-hidden ${isUserMessage ? 'bg-app-text/50 dark:bg-app-text/43' : ''}`}
          style={isUserMessage ? undefined : { backgroundColor: 'rgba(var(--primary-rgb, 59,130,246),0.15)' }}
          onClick={seek}
          onKeyDown={onBarKey}
          role="slider"
          tabIndex={0}
          aria-label={tr('chat.voice.progress')}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${fmt(currentTime)} / ${fmt(duration)}`}
          data-testid="voice-player-progress"
        >
          <div
            className={`absolute inset-y-0 left-0 rounded-full transition-all ${isUserMessage ? 'bg-app-text' : 'bg-primary'}`}
            style={{ width: `${progress}%` }}
          />
        </div>
        <div className={`flex justify-between text-mini tabular-nums ${isUserMessage ? 'text-app-text-secondary' : 'text-app-text-muted'}`}>
          <span>{fmt(currentTime)}</span>
          <span>{fmt(duration)}</span>
        </div>
      </div>
    </div>
  );
}

function MediaAudio({ path }: { path: string }) {
  const gone = useGone(path);
  if (typeof gone === 'string') return <FileRow path={path} gone={gone} />;
  return (
    <span data-testid="media-audio" className="block my-2 bg-elevated dark:bg-elevated rounded-lg p-3 border border-app-border-light">
      <span className="flex items-center gap-2 mb-2 text-body-lg leading-5 text-app-text-secondary"><Music aria-hidden className="w-4 h-4 shrink-0" />{getFileName(path)}</span>
      <audio controls className="w-full" preload="metadata" src={getMediaUrl(path)} />
    </span>
  );
}

const FILE_ROW = 'my-1 flex flex-wrap items-center gap-x-3 bg-elevated rounded-lg p-3 border border-app-border-light no-underline text-inherit';

/**
 * A file as a row: its name, and what can be done with it. Every media that
 * cannot be drawn ends here, so a file that is gone reads the same whatever it
 * was, and offers nothing to press.
 */
function MediaFile({ path, unplayable }: { path: string; unplayable?: boolean }) {
  return <FileRow path={path} unplayable={unplayable} gone={useGone(path)} />;
}

function FileRow({ path, unplayable, gone }: { path: string; unplayable?: boolean; gone: string | null | undefined }) {
  const tr = useT();
  const locale = useActiveLocale();
  const missing = typeof gone === 'string';
  const href = getMediaDownloadUrl(path);
  const save = { href, target: '_blank', rel: 'noopener noreferrer', download: getFileName(path) };
  const line = missing
    ? tr('chat.media.missing') + (gone && `: ${tr('chat.media.cleaned', { date: new Date(gone).toLocaleDateString(locale, { dateStyle: 'long' }) })}`)
    // Said only of a file that is there: a player also fails when the server is down.
    : unplayable && gone === null && tr('chat.media.unplayable');
  const about = (
    <>
      {missing ? <CircleSlash aria-hidden size={24} className="text-app-text-muted" /> : <FileIcon path={path} />}
      <span className="flex-1 min-w-0">
        <span data-testid="media-file-name" className="block text-body-lg leading-5 font-medium truncate">{getFileName(path)}</span>
        {/* Until the server answers the row keeps its height and promises nothing. */}
        <span className={`block text-compact leading-4 text-app-text-muted${line ? '' : ' uppercase'}`}>{line || (gone === null && `${getExtension(path)} file`) || '\u00a0'}</span>
      </span>
    </>
  );
  if (missing) return <span data-testid="media-missing" className={FILE_ROW}>{about}</span>;
  if (unplayable) {
    const action = 'inline-flex items-center coarse:min-h-11 text-body-lg leading-5 text-primary hover:underline';
    return (
      <span data-testid="media-unplayable" className={FILE_ROW}>
        {about}
        <span className="flex basis-full gap-6 pl-9 pt-1">
          <a href={href} className={action} onClick={(e) => { e.preventDefault(); openLink(getMediaUrl(path), { external: true }); }}>{tr('files.menu.open')}</a>
          <a {...save} className={action}>{tr('names.download')}</a>
        </span>
      </span>
    );
  }
  return (
    <a data-testid="media-file" {...save} className={`${FILE_ROW} hover:bg-app-hover transition-colors`}>
      {about}
      <Download size={16} className={`text-app-text-muted flex-shrink-0${gone === null ? '' : ' invisible'}`} />
    </a>
  );
}

/**
 * A video that may have been taken off the disk: the one row of a missing file,
 * with the date of the standing cleanup, instead of a player that cannot play.
 * Asked once, and the answer handed down to the row under the player.
 */
function MediaRemovableVideo({ path, children }: { path: string; children: (gone: null | undefined) => ReactNode }) {
  const gone = useGone(path);
  return typeof gone === 'string' ? <FileRow path={path} gone={gone} /> : <>{children(gone)}</>;
}

/**
 * A clip in a message: stopped until the person presses play, sound on when they
 * do (no `autoPlay`, no `muted`), and the file to save underneath. The player is
 * in its final box from the first frame (the server's size, 16:9 without one),
 * so nothing moves when it loads. `[0, 0]` is a recording with no picture.
 */
function MediaVideo({ path, gone }: { path: string; gone: null | undefined }) {
  const size = useContext(MediaSizesContext)?.[path];
  const [turned, setTurned] = useState<'audio' | 'unplayable'>();
  if (turned === 'unplayable') return <FileRow path={path} unplayable gone={gone} />;
  if (turned || size?.[0] === 0) return <MediaAudio path={path} />;
  return (
    <span data-testid="media-video" className="block my-1">
      {/* The player is out of the flow: in it a percentage height is solved again at every nested flex box above, and WebKit hangs on the board. */}
      <span className="relative block max-w-full rounded-lg overflow-hidden bg-app-hover dark:bg-elevated" style={clipBoxStyle(size)}>
        <ClipPlayer
          src={getMediaUrl(path)}
          name={getFileName(path)}
          onNoPicture={() => setTurned(size ? 'unplayable' : 'audio')}
          onFail={() => setTurned('unplayable')}
        />
      </span>
      <FileRow path={path} gone={gone} />
    </span>
  );
}

export function MediaRenderer({ path, isVoice, isUserMessage }: { path: string; isVoice?: boolean; isUserMessage?: boolean }) {
  if (isVoice) return <VoiceMessagePlayer path={path} isUserMessage={isUserMessage} />;
  if (isVideoPath(path)) {
    return <MediaRemovableVideo key={path} path={path}>{(gone) => <MediaVideo path={path} gone={gone} />}</MediaRemovableVideo>;
  }
  if (isImagePath(path)) return <MediaImage path={path} />;
  if (AUDIO_RE.test(path)) return <MediaAudio path={path} />;
  return <MediaFile path={path} />;
}

export function ImageThumbnail({ file, onRemove }: { file: File; onRemove: () => void }) {
  const tr = useT();
  const [src] = useState(() => URL.createObjectURL(file));

  useEffect(() => {
    return () => { URL.revokeObjectURL(src); };
  }, [src]);

  return (
    <div className="relative inline-block">
      <ZoomableImage src={src} alt={file.name} className="w-16 h-16 object-cover rounded-lg border border-app-border-light" />
      <button type="button" onClick={onRemove} aria-label={tr('chat.attachments.removeFile', { name: file.name })} className="absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center hover:bg-red-600"><X className="w-3 h-3" aria-hidden="true" /></button>
    </div>
  );
}
