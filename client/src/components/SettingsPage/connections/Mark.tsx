/** The tile with a connection's icon, the same in the list and at the head of its detail. */
import type { LucideIcon } from 'lucide-react';

export function Mark({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span aria-hidden="true" className="flex h-8 w-8 flex-none items-center justify-center rounded-lg border border-app-border bg-surface text-app-text">
      <Icon size={15} />
    </span>
  );
}
