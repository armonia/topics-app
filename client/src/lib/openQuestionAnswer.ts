/**
 * Answering an open question, from the chat strip or from the bell: the answer
 * goes to the agent as an ordinary chat message that names the question (its
 * short id and its text), so it never reads as one of the messages the person
 * typed in the composer; the question closes only once the message went.
 */
import type { OpenQuestion } from '../types';
import { openQuestionApi } from './api';

type Send = (sessionKey: string, content: string) => Promise<boolean>;

let sender: Send | null = null;

/** The window's one chat sender, registered by the app shell. */
export function registerOpenQuestionSender(send: Send | null): void {
  sender = send;
}

/** The short id the agent reads in the answer. */
export function openQuestionRef(q: OpenQuestion): string {
  return q.id.slice(0, 8);
}

export async function answerOpenQuestion(
  q: OpenQuestion,
  sessionKey: string,
  answer: string,
  format: (vars: { question: string; answer: string; id: string }) => string,
  send: Send | null = sender,
): Promise<boolean> {
  if (!send) return false;
  const sent = await send(sessionKey, format({ question: q.question, answer, id: openQuestionRef(q) }));
  if (!sent) return false;
  await openQuestionApi.resolve(q.topicId, q.id);
  return true;
}
