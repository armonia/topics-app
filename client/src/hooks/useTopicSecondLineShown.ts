import { useSessionActivity, useTopicWaitingOn } from '../state/signals';
import { useAgentsAtWorkBreakdown } from '../state/childWork';
import { useSubjectWork } from '../state/subjectWork';
import { useTopicPreview, usePreviewsSettled } from '../state/topicPreviews';

/** Whether `TopicSubline` draws a line at all, the reserved one of the boot included. */
export function useTopicSecondLineShown(topicId: string | undefined): boolean {
  const activity = useSessionActivity(topicId);
  const agents = useAgentsAtWorkBreakdown(topicId);
  const waitingOn = useTopicWaitingOn(topicId);
  const preview = useTopicPreview(topicId);
  const settled = usePreviewsSettled();
  const work = useSubjectWork(topicId);
  return !!(work?.clock.plan || work?.held || activity || waitingOn || agents.atWork > 0 || preview || !settled);
}
