/**
 * Answering an open question, from the chat strip or from the bell: the answer
 * goes to the agent as an ordinary chat message that names the question (its
 * short id and its text), so it never reads as one of the messages the person
 * typed in the composer; the question closes as soon as the message is on its way, not when the turn ends.
 */
import type { OpenQuestion } from '../types';
import { openQuestionApi } from './api';

type Send = (sessionKey: string, content: string) => Promise<boolean>;

/** How long a send may take to refuse before the question is closed anyway. */
const SEND_GRACE_MS = 400;

let sender: Send | null = null;

/** The window's one chat sender, registered by the app shell. */
export function registerOpenQuestionSender(send: Send | null): void {
  sender = send;
}

/** The short id the agent reads in the answer. */
export function openQuestionRef(q: OpenQuestion): string {
  return q.id.slice(0, 8);
}

/** The text the agent reads: fixed English, so the thread can recognise it later (see `parseOpenQuestionAnswer`). */
export function openQuestionAnswerText(q: OpenQuestion, answer: string): string {
  return `Answer to open question ${openQuestionRef(q)} «${q.question}»: ${answer}`;
}

// The agent's text in both wordings (the Italian one was sent before the fixed English text).
const ANSWER_TEXT = /^(?:Answer to open question|Risposta alla domanda aperta) [0-9a-f]{8} «([\s\S]*?)»: ([\s\S]*)$/;

/** The question and the answer inside a message sent by `answerOpenQuestion`, or null: the person sees «question → choice», never the id. */
export function parseOpenQuestionAnswer(content: string): { question: string; answer: string } | null {
  const m = ANSWER_TEXT.exec(content.trim());
  return m ? { question: m[1], answer: m[2] } : null;
}

export async function answerOpenQuestion(
  q: OpenQuestion,
  sessionKey: string,
  answer: string,
  send: Send | null = sender,
): Promise<boolean> {
  if (!send) return false;
  // The question leaves the deck as soon as the message is on its way: a send resolves only when the agent's turn ends, and the deck must not wait for that.
  const sending = send(sessionKey, openQuestionAnswerText(q, answer));
  const outcome = await Promise.race([sending, new Promise<'pending'>((r) => setTimeout(() => r('pending'), SEND_GRACE_MS))]);
  if (outcome === false) return false;
  await openQuestionApi.resolve(q.topicId, q.id);
  return true;
}
