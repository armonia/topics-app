/**
 * The pictures a question carries, as both sides read them.
 *
 * A question about something visual is answered by looking: the agent passes
 * the files it already wrote (`images` on the question, `image` on an option)
 * and the panel draws them. One reader of the reference lives here so the
 * server (existence check, card attachments) and the panel agree on what a
 * reference points at.
 */

/** The most pictures one question carries; the panel is a card, not a gallery. */
export const MAX_QUESTION_IMAGES = 4;

interface QuestionWithImages {
  images?: readonly string[];
  options?: ReadonlyArray<{ image?: string } | string>;
}

/**
 * The file a reference points at: a plain path, a `file://` URL or an
 * `/api/media?path=` link (what the agent copies out of the media route).
 */
export function askImagePath(ref: string): string {
  const raw = ref.trim();
  if (raw.startsWith("file://")) {
    const path = decodeURIComponent(raw.slice("file://".length));
    // `file:///C:/x.png` leaves a slash in front of the drive letter.
    return /^\/[A-Za-z]:[/\\]/.test(path) ? path.slice(1) : path;
  }
  const media = raw.match(/\/api\/media\?(?:.*&)?path=([^&#]+)/);
  if (media) return decodeURIComponent(media[1]!);
  return raw;
}

/** One picture reference as an agent wrote it, or undefined when it is not one. */
export function cleanImageRef(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** The pictures of a question as an agent wrote them: strings only, at most `MAX_QUESTION_IMAGES`. */
export function cleanImageRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(cleanImageRef).filter((i): i is string => i !== undefined).slice(0, MAX_QUESTION_IMAGES);
}

/** Every picture of a set of questions, question images first, no repeats. */
export function questionImageRefs(questions: readonly QuestionWithImages[]): string[] {
  const seen = new Set<string>();
  for (const q of questions) {
    for (const ref of q.images ?? []) if (ref) seen.add(ref);
    for (const o of q.options ?? []) if (typeof o !== "string" && o.image) seen.add(o.image);
  }
  return [...seen];
}

// Picture nouns, Italian and English. Glued to a path, a slug or an extension
// they name a file, not something to look at.
const PICTURE_WORD =
  /(?<![\p{L}\p{N}_./-])(?:foto|fotografi[ae]|schermat[ae]|screenshots?|scatt[oi]|immagin[ei]|photos?|pictures?|images?)(?![\p{L}\p{N}_/-]|\.\w)/iu; // allow-italian: the words being matched

/** Whether a question speaks of photos or screenshots. Code spans and links do not count. */
export function talksAboutPictures(texts: ReadonlyArray<unknown>): boolean {
  return texts.some((t) => typeof t === "string" && PICTURE_WORD.test(t.replace(/```[\s\S]*?```|`[^`]*`|\bhttps?:\/\/\S+/g, " ")));
}
