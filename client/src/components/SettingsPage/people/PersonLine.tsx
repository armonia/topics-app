/** One person as a row of a list: the face, the name that opens their profile, a line, the gestures. */
import type { ReactNode } from 'react';
import type { PersonWithProfile } from '../../../lib/api';
import { openPersonProfile } from '../../../state/profileTarget';
import { PressArea } from '../../../ui/primitives/Bare';
import { PersonAvatar } from '../../Profile/PersonAvatar';

export function PersonLine({ person, line, children, testId }: {
  person: PersonWithProfile;
  line?: ReactNode;
  children?: ReactNode;
  testId: string;
}) {
  const name = person.github?.name || person.displayName;
  return (
    <div data-testid={testId} className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2 coarse:min-h-14">
      <PressArea onClick={() => openPersonProfile(person.id)} className="flex min-w-40 flex-1 items-center gap-3 rounded-md text-left coarse:min-h-11">
        <PersonAvatar github={person.github} name={name} size={32} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-prose leading-5 text-app-text">{name}</span>
          {line && <span className="block text-compact leading-4.5 text-app-text-secondary">{line}</span>}
        </span>
      </PressArea>
      {children && <span className="ml-auto flex flex-none items-center gap-2">{children}</span>}
    </div>
  );
}
