/** The day written above a message when it is not the day of the one before it. */
export const getDateSeparator = (ts: string, prevTs: string | undefined, tr: (key: string) => string, loc: string): string | null => {
  try {
    const date = new Date(ts);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 86400000);
    const msgDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

    if (prevTs) {
      const prevDate = new Date(prevTs);
      const prevMsgDate = new Date(prevDate.getFullYear(), prevDate.getMonth(), prevDate.getDate());
      if (msgDate.getTime() === prevMsgDate.getTime()) return null;
    }

    if (msgDate.getTime() === today.getTime()) return tr('chat.date.today');
    if (msgDate.getTime() === yesterday.getTime()) return tr('chat.date.yesterday');
    return date.toLocaleDateString([loc], { weekday: 'long', month: 'short', day: 'numeric' });
  } catch {
    return null;
  }
};
