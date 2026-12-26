/**
 * client/src/lib/i18n-health-en.ts - one sentence per problem type of the
 * agents' system health (server/system/health.ts), in English. Same keys as
 * i18n-health-it.ts.
 */
import type { Dict } from './i18n-types';

const HEALTH_EN: Dict = {
  'health.problem.job-without-agent': 'The scheduled job "{job}" has no agent to run it, so it never does anything.',
  'health.problem.chat-unnamed': 'A chat has no name ({chat}), so you cannot tell what it is about.',
  'health.problem.source-contradiction': 'Two sources say different things about {about}: {first} against {second}. Choose which one counts.',
  'health.problem.memory-unreceived.agent': 'The memory of {agent} holds notes that no agent receives.',
  'health.problem.memory-unreceived.count': '{count} project memories hold notes that no agent receives.',
  'health.problem.memory-unreceived.store': 'The memory "{store}" holds notes that no agent receives.',
  'health.problem.memory-index-missing.agent': 'The memory of {agent} has notes but no index, so the agent cannot find them.',
  'health.problem.memory-index-missing.store': 'The memory "{store}" has notes but no index, so the agent cannot find them.',
  'health.problem.memory-index-over-limit.agent': 'The index of the memory of {agent} is too long: the part past the limit is never read.',
  'health.problem.memory-index-over-limit.store': 'The index of the memory "{store}" is too long: the part past the limit is never read.',
  'health.problem.memory-index-near-limit.agent': 'The index of the memory of {agent} is at {percent}% of the limit a harness reads before cutting it.',
  'health.problem.memory-index-near-limit.store': 'The index of the memory "{store}" is at {percent}% of the limit a harness reads before cutting it.',
  'health.problem.memory-injects-without-source': '{system} still adds memory to sessions without being a source: two systems answer the same prompt.',
  'health.problem.tool-down': 'The tool server "{tool}" is down, so agents cannot use it.',
  'health.problem.tool-down.reason': 'The tool server "{tool}" is down ({reason}), so agents cannot use it.',
  'health.problem.persona-file-missing': '{agent} is missing {files}, which describes who it is.',
  'health.problem.rules-single-agent': 'Your rules live only in the soul of {agent}: the other agents never read them. Run the soul migration to move them to the shared rules.',
  'health.problem.project-duplicate': 'Two projects have the same name or folder ("{project}"), so the sidebar cannot tell them apart.',
  'health.problem.project-pin-orphan': 'The sidebar pins a folder that is not a project ({path}).',
  'health.problem.project-pin-archived': 'The sidebar pins the archived project "{project}".',
  'health.problem.notification-ghost-topic': '{count} unseen notifications point at a chat that no longer exists, so nobody can clear them.',
  'health.problem.notification-stale-review': '{count} "ready for review" notifications point at a card that is no longer in review.',
  'health.problem.rust-front-down': 'The Rust front server is on but not running: Bun answers alone.',
  'health.problem.rework-high': 'The server sent work back {count} times in the last 24 hours, over the limit of {threshold}.',
};

export default HEALTH_EN;
