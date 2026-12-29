/** The line that says what an agent's card is missing to finish by itself. Grey: it is a note, not an alarm. */
export function IncompleteChipView({ chip }: { chip: { label: string; title: string } }) {
  return (
    <span
      data-testid="card-incomplete"
      title={chip.title}
      className="min-w-0 truncate rounded bg-black/5 px-1.5 py-0.5 text-compact leading-4 text-app-text-secondary dark:bg-white/10 md:text-mini"
    >{chip.label}</span>
  );
}
