/**
 * The sentence for what an agent is doing, in the person's language, from the
 * one catalogue (`shared/tool-phrase.ts`, words in `i18n-doing-*`). Every
 * surface that says it calls this: a new tool or a better word is one change.
 */
import type { Act } from '../../../shared/shell-act';
import type { Doing } from '../../../shared/tool-phrase';
import { toolDoing, toolWordsReady } from './toolWords';
import { getBoardTasks } from './boardTasksStore';
import { findByTaskRef } from '../../../shared/task-tool';

export type Tr = (key: string, vars?: Record<string, string>) => string;

const sayAct = (tr: Tr, act: Act): string => tr(`doing.${act.key}`, { what: act.what ?? '', where: act.where ?? '' });
/** Mid-sentence, the first letter goes small, but never the one of an acronym (`API`, `PR`). */
const lower = (s: string): string => (/^\p{Lu}\p{Ll}/u.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** The title of a card the window has at hand; without one the sentence says «a card», never an id. */
const titleOf = (ref: string): string | undefined => findByTaskRef(getBoardTasks(), ref)?.text;

export function sayDoing(tr: Tr, doing: Doing, cardTitle: (ref: string) => string | undefined = titleOf): string {
  if (doing.text && !doing.background) return doing.text;
  if (!toolWordsReady()) return tr('doing.any');
  let act: Act = doing;
  if (doing.key.startsWith('card.')) {
    const what = doing.what ?? (doing.card && cardTitle(doing.card));
    // A key with no `…Some` twin never had an object to lose: `tr` gives back what it does not know.
    const some = `${doing.key}Some`;
    act = what ? { key: doing.key, what } : { key: tr(`doing.${some}`) === `doing.${some}` ? doing.key : some };
  }
  let said = doing.text ?? sayAct(tr, act);
  if (doing.then) said = tr('doing.and', { first: said, then: lower(sayAct(tr, doing.then)) });
  if (doing.host) said = tr('doing.onHost', { act: said, host: doing.host });
  return doing.background ? tr('doing.background', { act: lower(said) }) : said;
}

/** A call by name and arguments, for the surfaces that have both. */
export function sayCall(tr: Tr, name: string, args: unknown, cardTitle?: (ref: string) => string | undefined): string {
  return sayDoing(tr, toolDoing(name, args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined), cardTitle);
}

/**
 * A call by name and the ONE line of input the server keeps for a card or a
 * CLI child (`summarizeToolInput`): which argument it was depends on the tool,
 * so it is offered under every name the catalogue looks for.
 */
export function sayLine(tr: Tr, name: string, input: string | null | undefined): string {
  const line = input?.trim();
  if (!line) return sayCall(tr, name, undefined);
  return sayCall(tr, name, { command: line, file_path: line, path: line, pattern: line, query: line, url: line, name: line, text: line });
}

/** What the server gives a last line of text (`lastLine`, routes/live-work.ts). */
const ROW_CHARS = 200;

/** `Bash: npm test`, the line the server keeps of a CLI child's tool, as a sentence; any other text is left as it is, never longer than a row (a tool nobody knows may carry a whole command). */
export function sayToolLine(tr: Tr, line: string): string {
  const m = /^([\w.-]+): (.+)$/s.exec(line);
  const name = m?.[1] ?? line;
  if (!/^[A-Za-z][\w.-]*$/.test(name) || toolDoing(name, undefined).guessed) return line.length > ROW_CHARS ? `${line.slice(0, ROW_CHARS - 1)}…` : line;
  return sayLine(tr, name, m?.[2]);
}
