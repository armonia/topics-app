import { stripMarkdown } from '../../lib/stripMarkdown';
import { sayLine, type Tr } from '../../lib/doing';
import type { LiveTool } from './constants';

/**
 * The one line a card in progress prints under its title, and nothing more.
 *
 * It is what the running tool does, in words (`lib/doing.ts`), or else the
 * first line of the agent's last word. Never the whole text: the full word is
 * in the thread. A retry wait or a card that is not working prints no step,
 * and the machine's note never becomes the line: it stays folded under the show toggle.
 */
export function cardProgressLine({ tr, lastTool, retry, working, showsQuestion, bodyText }: {
  tr: Tr;
  lastTool: LiveTool | null | undefined;
  retry: unknown;
  working: boolean;
  showsQuestion: boolean;
  /** The agent's word the body shows, already past the machine-note check. */
  bodyText: string | null | undefined;
}): string {
  if (lastTool && !retry && working) {
    return sayLine(tr, lastTool.name, lastTool.input, lastTool.reading);
  }
  if (showsQuestion && bodyText) {
    return (stripMarkdown(bodyText).split('\n').find((l) => l.trim()) ?? '').trim();
  }
  return '';
}
