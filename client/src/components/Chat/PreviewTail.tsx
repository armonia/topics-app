import { memo } from 'react';
import { aboveChatNotice } from '../../lib/selectionStyles';
import { useTopicPreview } from '../../state/topicPreviews';

/**
 * First frame from what the client already holds: the sidebar preview is the
 * last message of this chat. It sits at the bottom, where the real last row
 * will land, and goes away with the skeleton.
 *
 * A leaf on purpose: the preview store wakes on every `message:new` and on the
 * boot hydration, and a subscription in MessageList re-rendered the whole list
 * synchronously at those moments, while Virtuoso was measuring or following a
 * stream. Here a preview change re-renders this box only.
 */
export const PreviewTail = memo(function PreviewTail({ topicId, isMobile, bottom }: { topicId: string; isMobile: boolean; bottom: number }) {
  const preview = useTopicPreview(topicId);
  if (!preview) return null;
  const mine = preview.role === 'user';
  return (
    <div
      data-preview-tail
      aria-hidden
      className={`absolute inset-x-0 z-10 flex pointer-events-none ${isMobile ? 'px-2' : 'px-4'} ${mine ? 'justify-end' : 'justify-start'}`}
      style={{ bottom: aboveChatNotice(bottom) }}
    >
      <div className={`rounded-lg px-3 py-2 max-w-[85%] text-compact text-primary ${mine ? 'bg-primary/10' : 'bg-app-hover'}`}>
        {preview.text}
      </div>
    </div>
  );
});
