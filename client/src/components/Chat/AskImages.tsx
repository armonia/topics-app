import { useState } from 'react';
import { ImageOff, Images, Maximize2 } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { getMediaUrl } from '../../lib/api';
import { askImagePath, questionImageRefs } from '../../../../shared/ask-images';
import { basename } from '../../lib/path-utils';
import { ImageLightbox } from '../Shared/ImageLightbox';
import { TextButton } from '../../ui/primitives/Button';
import { PHOTO_ROW, optionsInRow, photoClass, type PicturedQuestion } from './askPhotoLayout';

const pictureName = (q: PicturedQuestion, ref: string) => {
  const path = askImagePath(ref);
  return q.options.find((o) => o.image === ref)?.label ?? (basename(path) || path);
};

/** Full screen, from picture to picture of the same question. */
function PictureViewer({ question, start, onClose }: { question: PicturedQuestion; start: number; onClose: () => void }) {
  const refs = questionImageRefs([question]);
  const [index, setIndex] = useState(start);
  const ref = refs[index];
  if (!ref) return null;
  return (
    <ImageLightbox
      src={getMediaUrl(askImagePath(ref))}
      alt={pictureName(question, ref)}
      onClose={onClose}
      gallery={{ index, total: refs.length, onChange: setIndex }}
    />
  );
}

/** The sign that a picture enlarges, in words and not only as a glyph. */
function EnlargeSign() {
  const tr = useT();
  return <><Maximize2 aria-hidden className="h-3.5 w-3.5" />{tr('ask.image.enlarge')}</>;
}
const ENLARGE_SIGN = 'absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-black/65 px-2 py-1 text-compact text-white';

function MissingPicture({ name }: { name: string }) {
  const tr = useT();
  return (
    <div data-testid="ask-image-missing" className="inline-flex items-center gap-1.5 rounded-md bg-app-hover px-2 py-1.5 text-compact text-app-text-muted">
      <ImageOff aria-hidden className="h-4 w-4" />{tr('ask.image.missing')}: {name}
    </div>
  );
}

/** One picture that opens full screen when touched. A file that does not load says so. */
export function Photo({ question, image, alone }: { question: PicturedQuestion; image: string; alone: boolean }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const name = pictureName(question, image);
  if (broken) return <MissingPicture name={name} />;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`${tr('ask.image.open')}: ${name}`}
        className="relative block shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-app-border hover:opacity-90"
      >
        <img data-testid="ask-question-image" src={getMediaUrl(askImagePath(image))} alt={name} loading="lazy" className={photoClass(alone)} onError={() => setBroken(true)} />
        <span className={ENLARGE_SIGN} data-testid="ask-image-enlarge"><EnlargeSign /></span>
      </button>
      {open && <PictureViewer question={question} start={questionImageRefs([question]).indexOf(image)} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The pictures of the question itself, under its text. */
export function QuestionImages({ question }: { question: PicturedQuestion }) {
  const images = question.images ?? [];
  if (images.length === 0) return null;
  return (
    <div className="@container shrink-0 pb-1" data-testid="ask-question-images">
      <div className={PHOTO_ROW}>
        {images.map((ref) => <Photo key={ref} question={question} image={ref} alone={images.length === 1} />)}
      </div>
    </div>
  );
}

/**
 * The picture of one option. It sits INSIDE the option's label, so touching it
 * picks the option; the corner button is the other gesture, and opens the
 * viewer without choosing.
 */
export function OptionImage({ question, image, label }: { question: PicturedQuestion; image: string; label: string }) {
  const tr = useT();
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading');
  const [viewer, setViewer] = useState(false);
  if (state === 'missing') return <div className="mt-1"><MissingPicture name={label} /></div>;
  return (
    <div className="relative basis-full" data-testid="ask-option-image-box">
      {state === 'loading' && (
        <div data-testid="ask-image-loading" aria-hidden className="absolute inset-0 animate-pulse rounded-md bg-app-hover" />
      )}
      <img
        data-testid="ask-option-image"
        src={getMediaUrl(askImagePath(image))}
        alt={label}
        loading="lazy"
        className={`${photoClass(!optionsInRow(question))} rounded-md border border-app-border`}
        onLoad={() => setState('ready')}
        onError={() => setState('missing')}
      />
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setViewer(true); }}
        aria-label={`${tr('ask.image.open')}: ${label}`}
        data-testid="ask-option-image-zoom"
        className={`${ENLARGE_SIGN} hover:bg-black/80`}
      >
        <EnlargeSign />
      </button>
      {viewer && <PictureViewer question={question} start={questionImageRefs([question]).indexOf(image)} onClose={() => setViewer(false)} />}
    </div>
  );
}

/**
 * Where there is no room to draw them (a row of the bell): how many there are, and one touch to see them. It stands in
 * the row's line of words, inside the button that unfolds it: a press here, or in the viewer it opens, stays here.
 * The sign and the number alone: with the word, a phone had no room left for the chat's name and the age.
 */
export function PicturesSign({ question }: { question: PicturedQuestion }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const count = questionImageRefs([question]).length;
  if (count === 0) return null;
  return (
    <span className="flex-shrink-0" onClick={(e) => e.stopPropagation()}>
      <TextButton tone="quiet" data-testid="ask-pictures-button" title={tr('ask.image.count', { n: count })} aria-label={tr('ask.image.count', { n: count })} onClick={() => setOpen(true)} className="tap-expand inline-flex items-center gap-1 font-medium text-app-text">
        <Images size={12} aria-hidden="true" />
        {count}
      </TextButton>
      {open && <PictureViewer question={question} start={0} onClose={() => setOpen(false)} />}
    </span>
  );
}
