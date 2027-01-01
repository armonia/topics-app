/**
 * The board opens on «For you». A spec of the columns finds all cards, as a person who chose them in this window:
 * only where nothing was chosen, so a choice made by the test stands. An init script of a browser context.
 */
export const OPEN_ON_ALL_CARDS = () => {
  const read = Storage.prototype.getItem;
  Storage.prototype.getItem = function (this: Storage, key: string) {
    const value = read.call(this, key);
    return value === null && key.startsWith("topics.board.page:") ? "all" : value;
  };
};
