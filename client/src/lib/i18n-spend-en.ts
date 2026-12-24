/**
 * client/src/lib/i18n-spend-en.ts - the MONEY strings, in English.
 *
 * The mirror of `i18n-spend-it.ts`, which explains why the pair exists at all.
 * It stays a leaf like `i18n-en.ts`: it takes its type from `i18n-types.ts` and
 * imports nothing else, so it travels in the lazily loaded English chunk instead
 * of being pulled back into the eager bundle.
 */
import type { Dict } from './i18n-types';

const SPEND_EN: Dict = {
  'board.spend.title': 'What the agents used',
  'board.spend.window': '{amount} in the last 24h',
  'board.spend.total': '{amount} in all',
  'board.spend.unpriced': '{tokens} tokens of models with no known quota: they are not in this figure.',
  'board.spend.capTask': 'Cap per card (% of the week)',
  'board.spend.capDay': 'Cap per machine, 24h (% of the week)',
  'board.spend.capNone': 'none',
  'board.spend.capOn': 'on',
  'board.spend.capClear': 'Remove',
  'board.spend.noHistory': 'No quota history yet: an active cap can be removed, a new one cannot be set.',
  'board.spend.unknownPayment': 'How this machine pays is not known yet, by plan or per use: until it is, a new cap cannot be set. An active one can be removed.',
  'board.spend.capTaskDollars': 'Cap per card (dollars)',
  'board.spend.capDayDollars': 'Cap per machine, 24h (dollars)',
  'board.spend.unpricedDollars': '{tokens} tokens of models with no known price: they are not in this figure.',
  'board.spend.mixed': 'This machine also has a pay-per-use engine: the quota cap stops its jobs too.',
  'board.spend.mixedTask': 'For pay-per-use jobs the same cap is worth {task} per card.',
  'board.spend.mixedDay': 'For pay-per-use jobs the same cap is worth {day} in 24h.',
  'board.spend.mixedBoth': 'For pay-per-use jobs the same caps are worth {task} per card and {day} in 24h.',
  'board.spend.mixedNoHistory': 'This machine has a plan and a pay-per-use engine. The cap is in dollars until there is a quota history, and it stops the jobs of both.',
  'board.spend.usedDay': '{pct}% of the daily cap used.',
  'board.spend.overDayPlain': 'Daily cap passed: the next turn does not start.',
  'board.spend.capTaskNotePlain': 'A card that reaches its cap does not start its next turn, and writes it in its thread.',
  'board.spend.overDay': 'Daily cap passed ({spent} of {cap}): the next turn does not start.',
  'board.spend.leftDay': '{amount} left before the daily cap.',
  'board.spend.capTaskNote': 'A card that reaches {cap} does not start its next turn, and writes it in its thread.',
  'board.spend.noCaps': 'No cap: no brake, no warning. The number above shows anyway.',
  'board.spend.saveFailed': 'The cap was not saved: the previous one still applies. Try again.',

  'cost.title': 'Usage · context × calls',
  'cost.agent': 'Board agent',
  'cost.agentUnpriced': '(+{tokens} without quota)',
};

export default SPEND_EN;
