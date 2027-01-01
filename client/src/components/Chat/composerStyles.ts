/** Shared chat and task composer styles, without importing either component. */
/** An icon button of a composer row: 32 with the mouse, 44 under a finger
 *  (it was 32 on the phone too, usability audit 04/10). The glyph does not
 *  change, the box around it does. */
export const COMPOSER_ICON_BUTTON = 'w-8 h-8 coarse:w-11 coarse:h-11';

export const COMPOSER_CARD =
  'rounded-2xl shadow-md border border-app-border-light bg-surface';

/** The host keeps its existing mobile/desktop font-size choice.
 *  `coarse:py-3`: under a finger the field is 44 tall like the buttons beside
 *  it (it was 32, usability audit 04/10), and the line stays centred.
 *  Under 16rem (a narrow split cell) the placeholder keeps to one line and
 *  ends in an ellipsis: wrapped, it made the empty field two lines tall. */
export const COMPOSER_TEXTAREA =
  'flex-1 min-w-[4rem] px-1.5 py-1.5 coarse:py-3 leading-5 bg-transparent text-app-text placeholder-app-placeholder resize-none overflow-y-auto @max-[16rem]:placeholder:whitespace-nowrap @max-[16rem]:placeholder:overflow-hidden @max-[16rem]:placeholder:text-ellipsis';

/** The chat's empty field is one line at every width: what stands beside it changes (the model, a warning), the words never wrap. */
export const ONE_LINE_PLACEHOLDER = 'placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis';

/**
 * THE WORDS HAVE A ROW OF THEIR OWN (CHAT-FIELD-02/03): they take the whole width,
 * and «+», model, context and the send place stand under them. On the phone an
 * empty card with no caret folds to one row; there it is stacked with the caret in
 * it, or something in it. CSS only, so the textarea is never mounted again and
 * keeps its caret and its composition; and stacked in the first frame of a reload
 * that brings a draft (`data-filled`). One row again over the keyboard of a phone
 * on its side (`data-keyboard-tight`, index.css): the words come first there.
 */
export const COMPOSER_ROW_STACKS = 'composer-row group/row md:flex-wrap data-writing:flex-wrap data-filled:flex-wrap';
export const COMPOSER_FIELD_STACKS = 'composer-words md:order-first md:basis-full group-data-writing/row:order-first group-data-writing/row:basis-full group-data-filled/row:order-first group-data-filled/row:basis-full';
