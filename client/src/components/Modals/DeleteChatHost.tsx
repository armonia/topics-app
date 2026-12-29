import { useDeleteChatAsk } from '@/state/deleteChat';
import { DeleteChatDialog } from './DeleteChatDialog';

export default function DeleteChatHost() {
  const topic = useDeleteChatAsk((s) => s.topic);
  const close = useDeleteChatAsk((s) => s.close);
  return topic ? <DeleteChatDialog key={topic.id} topic={topic} onClose={close} /> : null;
}
