/** What the task service says of the questions a card asks while its agent works (types only). */
import type { OpenQuestion, OwedAnswer, OwedMessage } from "../../shared/open-questions";
import type { Task } from "./task-shapes";

export interface CardQuestionsService {
  /** What the card asks has changed: the card as it is now, for the frame. It also moves its attention. */
  questionsChanged(taskId: string): Task | null;
  /** The answers its agent has not received, as the one message that hands them over; null when it has them all. */
  owedAnswers(taskId: string): OwedMessage | null;
  /** These answers are with the agent: the node that runs the card took them, a brief carries them, or it read them on the card. */
  answersHandedOver(taskId: string, answers: readonly OwedAnswer[]): Task | null;
  /** The questions of a card at work on a node, as the node lists them. The card when something changed, else null. */
  mirrorQuestions(taskId: string, listed: readonly OpenQuestion[]): Task | null;
}
