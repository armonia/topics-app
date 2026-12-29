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
 *
 * It is drawn as the row it stands for (`MessageBubble`): the same column, the
 * same padding, the same size of text and a bubble only for the person. A
 * narrower one made the words wrap again as the row took its place.
 */
export const PreviewTail = memo(function PreviewTail({ topicId, isMobile, fontSize, bottom }: { topicId: string; isMobile: boolean; fontSize: number; bottom: number }) {
  const preview = useTopicPreview(topicId);
  if (!preview) return null;
  const mine = preview.role === 'user';
  return (
    <div data-preview-tail aria-hidden className="absolute inset-x-0 z-10 pointer-events-none" style={{ bottom: aboveChatNotice(bottom) }}>
      <div className={`chat-measure flex ${isMobile ? 'px-2' : 'pl-4 pr-[var(--chat-gutter-end,--spacing(4))]'} ${mine ? 'justify-end' : ''}`}>
        <div
          data-preview-words
          className={`text-prose leading-relaxed text-app-text ${mine ? 'max-w-[85%] rounded-2xl px-3 py-2 user-bubble bg-app-user-bubble' : 'max-w-full'}`}
          style={{ fontSize: `${fontSize}px`, overflowWrap: 'break-word', wordBreak: 'break-word' }}
        >
          {preview.text}
        </div>
      </div>
    </div>
  );
});
