import { errorSentence } from '../../lib/errorSentence';
import { useT } from '../../hooks/useT';

/**
 * The one line a sidebar panel shows when its read failed.
 *
 * The text that reaches here comes from a store (`useGitStatus`,
 * `useProjectFiles`) that kept whatever the transport said. Whatever it is, a
 * person gets a sentence: JSON written out becomes its sentence or the generic
 * one, never a wall of braces.
 */
export function ErrorLine({ text, className, testId }: { text: string; className?: string; testId?: string }) {
  const tr = useT();
  return <span className={className} data-testid={testId}>{errorSentence(text, tr)}</span>;
}
