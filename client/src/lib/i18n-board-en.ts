/**
 * English words of the board's chain editor and triage: read rarely, so they stay out of the first load.
 * The Italian half is in `i18n-board-it.ts`; both arrive through `i18n-board-words.ts`.
 */
const BOARD_TOOLS_EN: Record<string, string> = {
  'board.chain.edit': 'Edit chain',
  'board.chain.search': 'Find a card',
  'board.chain.editBefore': 'Comes after these',
  'board.chain.editAfter': 'These come after it',
  'board.triage.title': 'Proposals',
  'board.triage.none': 'No proposals.',
  'board.triage.accept': 'Accept',
  'board.triage.correct': 'Correct',
  'board.triage.reject': 'No',
  'board.triage.undo': 'Undo',
  'board.triage.version': 'Put in version “{version}”',
  'board.triage.branch': 'Put in “{version}”, group {area}',
  'board.triage.dependency': 'Must wait for: {cards}',
  'board.triage.duplicate': 'Duplicate of “{card}”',
  'board.triage.newVersion': 'New version “{name}” with {count} cards',
  'board.triage.closeVersion': 'Close “{version}” ({count} cards)',
  'board.triage.moveDate': 'Move the date of “{version}” from {from} to {to}',
  'board.triage.pickVersion': 'Version',
  'board.triage.pickCard': 'Card',
  'board.triage.state.applied': 'Applied',
  'board.triage.state.rejected': 'Refused',
  'board.triage.state.undone': 'Undone',
  'board.triage.state.stale': 'Outdated',
  'board.settings.triage': 'Automatic triage',
  'board.settings.triage.version': 'Version of a card',
  'board.settings.triage.branch': 'Group within the version',
  'board.settings.triage.dependency': 'Order between cards',
  'board.settings.triage.duplicate': 'Duplicates',
  'board.settings.triage.newVersion': 'New version',
  'board.settings.triage.closeVersion': 'Closing a version',
  'board.settings.triage.moveDate': 'Moving a date',
  'board.settings.triage.mode.apply': 'apply',
  'board.settings.triage.mode.propose': 'propose',
  'board.settings.triage.mode.off': 'off',
};

export default BOARD_TOOLS_EN;
