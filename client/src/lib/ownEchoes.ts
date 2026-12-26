/**
 * The texts an editor has told its parent and not yet got back (WINDOW-08).
 *
 * The parent keeps what is typed and hands it back as the content to show. On a slow
 * page it comes back late, when more has been typed: taken for a change from outside,
 * it erased the last letters. A text the editor said itself is never one.
 */
export interface OwnEchoes {
  /** The editor tells its parent this text. */
  told(text: string): void;
  /** Is this content one of them, coming back? The ones told before it will not come any more. */
  isBack(content: string): boolean;
}

/** A parent that never hands the text back must not make this grow. */
const MAX = 64;

export function ownEchoes(): OwnEchoes {
  let texts: string[] = [];
  return {
    told(text) { texts = [...texts.slice(1 - MAX), text]; },
    isBack(content) {
      const at = texts.lastIndexOf(content);
      // From outside: whatever was on its way back is older than this.
      texts = at < 0 ? [] : texts.slice(at + 1);
      return at >= 0;
    },
  };
}
