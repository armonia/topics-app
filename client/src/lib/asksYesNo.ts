/**
 * CAN A «YES» ANSWER THIS? A card whose question asks what, which or «this or that» must not offer «Approve»: the yes
 * would say nothing. Italian and English; where the words leave a doubt the answer is no, and the person writes.
 */
const WH = ['che', 'cosa', 'quale', 'quali', 'quanto', 'quanta', 'quanti', 'quante', 'chi', 'come', 'dove', 'quando', 'perché', // allow-italian: the words of a question
  'what', 'which', 'who', 'whom', 'whose', 'how', 'where', 'when', 'why'];
// A question word at the head of the sentence or of a clause, after the preposition that may lead it.
const ASKS_WHAT = new RegExp(`(?:^|[:,;(]\\s*|\\s[-–—]\\s)(?:(?:e|ma|a|di|da|in|con|su|per|and|but|so|to|for|with|on|at|from)\\s+)?(?:${WH.join('|')})(?![\\p{L}])`, 'iu'); // allow-italian: the prepositions that lead it. allow-emdash: a dash opens a clause
const EITHER = /(?<![\p{L}])(?:o|od|oppure|ovvero|or)(?![\p{L}])/iu; // allow-italian: «or»

export function asksYesNo(question: string): boolean {
  // What is quoted is the thing asked about, not the asking.
  const bare = question.replace(/«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/g, '…');
  const asked = bare.split(/(?<=[.!?])\s+/).filter((s) => s.trim().endsWith('?'));
  return asked.length > 0 && asked.every((s) => !ASKS_WHAT.test(s.trim()) && !EITHER.test(s));
}

/** Is «Approve» one of the card's own buttons? Where it is not, the card's menu has to offer it, or nothing does. */
export const approvalOnFace = (openQuestion: boolean, question: string): boolean => !openQuestion || asksYesNo(question);
