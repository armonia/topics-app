/**
 * The node recipe's own bench for the CLI updater, run from the unit suite.
 *
 * @covers MACHINE-85
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('a second lap on an up to date node reloads nothing', () => {
  const bench = join(import.meta.dir, '../../deploy/cloud-node/test_node_pool.py');
  const run = Bun.spawnSync(['python3', bench, 'ClaudeCliStaysCurrent'], { stderr: 'pipe' });
  expect(run.exitCode, run.stderr.toString().slice(-2000)).toBe(0);
}, 60_000);
