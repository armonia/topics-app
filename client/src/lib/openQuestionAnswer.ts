/**
 * Answering an open question, from the chat strip or from the bell: the answer
 * goes to the agent as an ordinary chat message that names the question (its
 * short id and its text), so it never reads as one of the messages the person
 * typed in the composer. The server closes the question when it stores that
 * message; nothing here closes it, so an answer that never left leaves it open.
 */
import type { OpenQuestion } from '../types';
import { traceViewAfterAnswer } from './answerViewTrace';
import { openQuestionAnswerLead, splitOpenQuestionAnswers } from '../../../shared/open-questions';

type Send = (sessionKey: string, content: string) => Promise<boolean>;

let sender: Send | null = null;

/** The window's one chat sender, registered by the app shell. */
export function registerOpenQuestionSender(send: Send | null): void {
  sender = send;
}

/** For the other surfaces that write to a chat from outside its composer (FILE-32). */
export const windowChatSender = (): Send | null => sender;

/** The text the agent reads: fixed English, so the thread can recognise it later (see `splitOpenQuestionAnswers`). */
export function openQuestionAnswerText(q: OpenQuestion, answer: string): string {
  return `${openQuestionAnswerLead(q)} ${answer}`;
}

/** The question and the answer of a message that is nothing else, or null: the person sees «question → choice», never the id. */
export function parseOpenQuestionAnswer(content: string): { question: string; answer: string } | null {
  const [first, ...rest] = splitOpenQuestionAnswers(content);
  return first?.kind === 'answer' && rest.length === 0 ? { question: first.question, answer: first.answer } : null;
}

/** False when the answer did not go; a send may resolve only at the end of the agent's turn. */
export async function answerOpenQuestion(
  q: OpenQuestion,
  sessionKey: string,
  answer: string,
  send: Send | null = sender,
): Promise<boolean> {
  if (!send) return false;
  traceViewAfterAnswer(q.topicId);
  return send(sessionKey, openQuestionAnswerText(q, answer));
}
