import { setTimeout as sleep } from 'node:timers/promises';
import { scenarioOptions } from '../../e2e/stack.js';
import type { ScenarioDriver } from '../scenario.js';

/**
 * Opening and closing a turn's pieces while it runs: a lone edit folded
 * once done, a focused folded bundle, the bundle open with a step's
 * details, its thought step open, and the scrollback after the turn. `SCENARIO_NO_COLOR=1` draws it without colour.
 */
export const options = scenarioOptions({
  shell: '/bin/zsh',
  cols: 100,
  rows: 40,
  ...(process.env.SCENARIO_NO_COLOR ? { env: { NO_COLOR: '1' } } : {}),
});

const MARK = '▌';

export default async (driver: ScenarioDriver): Promise<void> => {
  await driver.type('::');
  await driver.waitForText(/Fake Agent · new thread/, { timeoutMs: 15_000 });
  await driver.type('unfold me please');
  await driver.press('enter');
  await driver.waitForText('Running sleep', { timeoutMs: 20_000 });

  // The edit on its own, done: folded to its row.
  await driver.press('up');
  await driver.waitForText(new RegExp(`^${MARK}✓ ~ Edited`, 'm'));
  await sleep(200);
  await driver.screenshot('lone-tool-folded');

  await driver.press('up');
  await driver.waitForText(new RegExp(`^${MARK}▸ 3 steps`, 'm'));
  await sleep(200);
  await driver.screenshot('folded-focused');

  // Unfolded: the thought before the tool calls is its first step; the command opened.
  await driver.press('enter');
  await driver.press('down', 4);
  await driver.press('enter');
  await driver.waitForText(/not ok 1 - greet adds a comma/);
  await sleep(200);
  await driver.screenshot('bundle-open-step-open');

  await driver.press('up', 3);
  await driver.waitForText(new RegExp(`^${MARK} +✻ Thought`, 'm'));
  await driver.press('enter');
  await driver.waitForText(/Then I will fix the greeting/);
  await sleep(200);
  await driver.screenshot('bundle-thought-open');

  await driver.press('ctrl-c');
  await driver.waitForText(/◼ Stopped/, { timeoutMs: 20_000 });
  await driver.waitForStable({ quietMs: 300 });
  await driver.screenshot('after-the-turn');
};
