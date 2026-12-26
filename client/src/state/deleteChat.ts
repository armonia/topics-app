/**
 * Which chat «delete forever» is being asked about. The menus only ask: the
 * dialog is drawn once, by the app (`DeleteChatHost`), so it outlives the menu.
 */
import { create } from 'zustand';

interface DeleteChatAsk {
  topic: { id: string; name: string } | null;
  ask: (topic: { id: string; name: string }) => void;
  close: () => void;
}

export const useDeleteChatAsk = create<DeleteChatAsk>((set) => ({
  topic: null,
  ask: (topic) => set({ topic: { id: topic.id, name: topic.name } }),
  close: () => set({ topic: null }),
}));
