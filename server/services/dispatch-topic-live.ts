// A task binding is alive only while its topic exists AND is not archived:
// an archived topic is gone for dispatch, exactly like a deleted one.
export function dispatchTopicIsLive(topic: { archived?: boolean | number | null } | null | undefined): boolean {
  return !!topic && !topic.archived;
}
