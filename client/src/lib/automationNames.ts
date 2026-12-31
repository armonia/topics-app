/**
 * The name a person reads. An automation nobody described keeps the label its
 * system gave it («com.acme.disk-check»): here it is called by the first
 * sentence of what it does or, with none, by the words the caller makes from
 * where and when it runs. The label stays in the technical details.
 */
import type { AutomationItem } from './automationList';

const LONGEST = 80;

/** Lower-case words tied by dots, dashes, slashes or colons, with no space: a label, not a name. */
export function isIdentifier(text: string): boolean {
  return /^[a-z0-9]+(?:[._:/-]+[a-z0-9]+)+$/.test(text.trim());
}

function firstSentence(text: string): string {
  const sentence = text.trim().split(/[.;\n](?:\s|$)/)[0]!.trim();
  if (sentence.length <= LONGEST) return sentence;
  return `${sentence.slice(0, LONGEST).replace(/\s+\S*$/, '')}…`;
}

/** «disk-check: frees the space» reads «Frees the space»: the label in front of a real title goes too. */
function withoutLabel(title: string): string {
  const cut = /^([a-z0-9]+(?:[._-][a-z0-9]+)+):\s+(\S.*)$/.exec(title);
  return cut ? cut[2]!.charAt(0).toLocaleUpperCase() + cut[2]!.slice(1) : title;
}

export function withHumanNames(items: AutomationItem[], unnamed: (item: AutomationItem) => string): AutomationItem[] {
  const named = items.map((item) => {
    const title = isIdentifier(item.title) ? (item.hub?.what ? firstSentence(item.hub.what) : unnamed(item)) : withoutLabel(item.title);
    return title === item.title ? item : { ...item, title };
  });
  // The same list when no name changed: whoever keeps it in a memo keeps it.
  return named.some((item, i) => item !== items[i]) ? named : items;
}
