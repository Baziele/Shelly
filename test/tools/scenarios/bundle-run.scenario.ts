import { scenarioOptions } from '../../e2e/stack.js';
import type { ScenarioDriver } from '../scenario.js';

/**
 * An agent thinking between its tool calls: the run, thoughts and tools
 * alike, is one bundle, unfolded while it runs and folded once the answer
 * comes. `SCENARIO_NO_COLOR=1` draws it without colour.
 */
export const options = scenarioOptions({
  shell: '/bin/zsh',
  cols: 100,
  rows: 30,
  ...(process.env.SCENARIO_NO_COLOR ? { env: { NO_COLOR: '1' } } : {}),
});

export default async (driver: ScenarioDriver): Promise<void> => {
  await driver.type('::');
  await driver.waitForText(/Fake Agent · new thread/, { timeoutMs: 15_000 });
  await driver.type('interleave thinking');
  await driver.press('enter');
  // A thought streaming inside the bundle: its headline shimmers among the steps.
  await driver.waitForText(/^ +✻ Adding the comma/m, { timeoutMs: 20_000 });
  await driver.waitForText(/template ▍/);
  await driver.screenshot('thought-streaming-in-bundle');
  // The edit runs a while: the bundle so far, its thoughts among its steps.
  await driver.waitForText(/Running Edit|~ Edited/, { timeoutMs: 20_000 });
  await driver.waitForText(/^ +✻ Thought .* · Adding the comma/m);
  await driver.screenshot('running-bundle');

  await driver.waitForText(/Added the comma/, { timeoutMs: 20_000 });
  await driver.waitForStable({ quietMs: 300 });
  await driver.screenshot('after-the-turn');
};
