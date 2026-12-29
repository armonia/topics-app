import type { MainKey } from '../../lib/answerKeys';
import { ENTER, MOD_ENTER, ARIA_MOD_ENTER } from '../../lib/shortcutLabel';
import { ButtonKey } from './Chip';

/** The key of a dialog's main answer, inside the button that gives it. */
export function MainKeyHint({ mainKey, fill }: { mainKey: MainKey; fill: boolean }) {
  return <ButtonKey keys={mainKey === 'enter' ? ENTER : MOD_ENTER} tone={fill ? 'fill' : 'plain'} />;
}

/** What makes a button the main answer of its dialog: `useModalDialog` looks for it. */
// eslint-disable-next-line react-refresh/only-export-components -- the two halves of one mark: the sign and the key it promises
export const mainAnswerProps = (mainKey: MainKey) => ({
  'data-main-answer': mainKey,
  'aria-keyshortcuts': mainKey === 'mod' ? ARIA_MOD_ENTER : `Enter ${ARIA_MOD_ENTER}`,
});
