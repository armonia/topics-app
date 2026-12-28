/**
 * HOW MANY TIMES A CHAT HAS LOOKED AT AN IMAGE, AND WHAT IS LEFT WHEN IT GOES.
 *
 * The history keeps a limited number of images. The placeholder of one that
 * left used to send the model back to the file: reading it pushed another one
 * out, and a sub-agent with 36 images re-read them for over an hour, rewriting
 * the prompt cache at every step.
 *
 * The count lives in the history itself (the `[image id …]` each read and each
 * placeholder carries), so it holds across turns, a turn host and a restart
 * with no state of its own. The id is the file's content: a rewritten
 * screenshot under the same name is a new image.
 */
import { crc32 } from "node:zlib";
import { pathFromImageCaption } from "./image-normalize";

/**
 * Above this many looks the read is refused. Healthy chats re-open a file up to
 * 8 times (look, fix, look again); the runaway one reached 94.
 */
export const MAX_IMAGE_VIEWS = 8;

const VIEWED = "[image already viewed, no longer in context";
const NOT_SHOWN = "[image not shown: the request could not carry it";
const ID_IN_CAPTION = /^.+ \(\d+x\d+, image attached\)\n\[image id ([0-9a-f]+-[0-9a-f]+)\]/;
const ID_ANYWHERE = /\[image id ([0-9a-f]+-[0-9a-f]+)\]/;

export function imageContentId(bytes: Buffer): string {
  // CRC and length: the turn host computes the same id with no hashing library.
  return `${crc32(bytes).toString(16).padStart(8, "0")}-${bytes.length.toString(16)}`;
}

/** The lines `read_file` writes under the caption. `views`: looks before this one. */
export function imageViewNote(id: string, views: number): string {
  const count = views > 0 ? ` Opened ${views + 1} of ${MAX_IMAGE_VIEWS} times in this chat.` : "";
  return `[image id ${id}] Write down what you see now: older images leave the context.${count}`;
}

export function imageRefusal(path: string): string {
  return `refused: you have already opened this image ${MAX_IMAGE_VIEWS} times in this chat (${path}). `
    + `It will not be shown again: conclude with what you have.`;
}

/**
 * What stands where an image was. `seen` false: it was dropped before any
 * request carried it, so it is not a look and carries no id.
 */
export function imagePlaceholderText(path: string | undefined, caption: string | undefined, seen: boolean): string {
  const where = path ? `: ${path}` : "";
  if (!seen) return `${NOT_SHOWN}${where}. Read it again, a few images at a time]`;
  const id = caption ? ID_IN_CAPTION.exec(caption)?.[1] : undefined;
  return `${VIEWED}${where}${id ? ` [image id ${id}]` : ""}. What you concluded about it above still holds]`;
}

export function isImagePlaceholder(text: string): boolean {
  return text.startsWith(VIEWED) || text.startsWith(NOT_SHOWN);
}

/** The id of the image a `tool_result` content showed, if it showed one. */
function viewedId(content: unknown): string | undefined {
  const text = Array.isArray(content)
    ? (content as Array<{ type?: string; text?: string }>).find((c) => c?.type === "text")?.text
    : content;
  if (typeof text !== "string") return undefined;
  return text.startsWith(VIEWED) ? ID_ANYWHERE.exec(text)?.[1] : ID_IN_CAPTION.exec(text)?.[1];
}

/** How many tool results among `blocks` were a look at image `id`. */
export function countImageViews(blocks: Iterable<{ type?: string; content?: unknown }>, id: string): number {
  let n = 0;
  for (const b of blocks) if (b.type === "tool_result" && viewedId(b.content) === id) n++;
  return n;
}

/**
 * What replaces a pruned image: the path `read_file` / `browser_screenshot`
 * already wrote into the sibling text block, pulled back out of `read_file`'s
 * own caption (`imageCaption`), or a generic notice when no path can be
 * recovered.
 */
function pathFromCaption(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const plain = pathFromImageCaption(text);
  if (plain) return plain;
  // `browser_screenshot inline:true` does not write a prose caption: its
  // caption is the raw JSON the handler already produced (`{"path":...}`),
  // which the regex above never matches. Without this branch the path was
  // lost every time the block being pruned was exactly a screenshot.
  try {
    const parsed = JSON.parse(text) as { path?: unknown };
    return typeof parsed.path === "string" ? parsed.path : undefined;
  } catch {
    return undefined;
  }
}

export function imagePlaceholder(blocks: unknown[], seen: boolean): string {
  const caption = blocks.find((b) => (b as { type?: string })?.type === "text") as { text?: string } | undefined;
  return imagePlaceholderText(pathFromCaption(caption?.text), caption?.text, seen);
}

/** A reply after message `index` means a request carried it: the model has seen what was in it. */
export function wasSent(messages: ReadonlyArray<{ role: string }>, index: number): boolean {
  return messages.slice(index + 1).some((m) => m.role === "assistant");
}
