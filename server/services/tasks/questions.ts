/** The questions a card asks while its agent works, for whoever holds the service (`services/card-questions.ts`). */
import type { Database } from "bun:sqlite";
import { mirrorNodeQuestions, owedAnswersMessage, setDelivered } from "../card-questions";
import type { TaskService } from "../tasks-service-types";
import type { createTasksShared } from "./shared";

export function createQuestionMethods(db: Database, shared: ReturnType<typeof createTasksShared>): Pick<TaskService, "questionsChanged" | "owedAnswers" | "answersHandedOver" | "mirrorQuestions"> {
  // With its counts, as the lists carry it: the frame is written over the board's row, and a zero would empty it.
  const fresh = (taskId: string) => {
    const row = shared.getTaskRow(taskId);
    return row ? shared.withSubtaskCounts([shared.rowToTask(row)])[0]! : null;
  };
  return {
    questionsChanged: fresh,
    owedAnswers: (taskId) => owedAnswersMessage(db, taskId),
    answersHandedOver(taskId, answers) {
      setDelivered(db, answers);
      return fresh(taskId);
    },
    mirrorQuestions: (taskId, listed) => (mirrorNodeQuestions(db, taskId, listed) ? fresh(taskId) : null),
  };
}
