/** Loads the phone's full-screen page only once a chat asks for one. */
import { lazy, Suspense } from 'react';
import { usePhonePage } from '../../state/phonePage';

const View = lazy(async () => {
  const { PhonePageView } = await import('./PhonePageView');
  return { default: PhonePageView };
});

export function PhonePageHost() {
  return usePhonePage() ? <Suspense fallback={null}><View /></Suspense> : null;
}
