import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { lastPromptRow } from '../tools/scenario.js';
import { type Stack, startStack } from './stack.js';

/*
 * Opening and closing a turn's pieces while it is on screen, through the
 * whole stack in a real pty: the keys, the mouse (opt-in), a resize, and
 * the scrollback the turn leaves, each piece once, as it was left.
 */

const MARK = '▌';

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.stop();
  stack = undefined;
});

/** Every row, scrollback included. */
const allLines = (stack: Stack): string[] => {
  const buffer = stack.driver.terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? '');
};

const count = (lines: readonly string[], pattern: RegExp): number => lines.filter((line) => pattern.test(line)).length;

/** Start the `fold` turn and wait for all of its pieces, the last command running. */
const startTurn = async (stack: Stack): Promise<void> => {
  const { driver } = stack;
  await driver.type('::');
  await driver.waitForText(':: Ask Shelly', { timeoutMs: 15_000 });
  await driver.type('unfold me please');
  await driver.press('enter');
  await driver.waitForText('Running sleep', { timeoutMs: 20_000 });
  await driver.waitForText(/↑↓ select/);
};

/** Stop the turn with Ctrl+C and wait for the prompt. */
const stopTurn = async (stack: Stack): Promise<string[]> => {
  await stack.driver.press('ctrl-c');
  await stack.driver.waitFor((lines) => lines.some((line) => /◼ Stopped/.test(line)) && lines[lastPromptRow(lines)]?.trimEnd() === '$', 'the turn to stop', { timeoutMs: 20_000 });
  return allLines(stack);
};

/** The turn's rows in scrollback, from the echoed request to its footer. */
const turnRows = (lines: readonly string[]): string[] => {
  const start = lines.findLastIndex((line) => line.includes(':: unfold me please'));
  const end = lines.findLastIndex((line) => /◼ Stopped/.test(line));
  return lines.slice(start + 1, end + 1);
};

/** For a failure message: the turn's rows. */
const shown = (lines: readonly string[]): string => `\n${lines.join('\n')}`;

describe('opening and closing a turn on screen', { timeout: 120_000 }, () => {
  it('opens and closes with the keys; the scrollback after holds each piece once, as it was left', async () => {
    stack = await startStack({ cols: 100, rows: 40 });
    const { driver } = stack;
    await startTurn(stack);

    // The first ↑ focuses the newest piece that opens: the edit (its diff is on screen).
    await driver.press('up');
    await driver.waitForText(new RegExp(`^${MARK}✓ ~ Edited`, 'm'));
    await driver.waitForText(/⏎ close/);
    // Up to the bundle, open it, then the second step's details.
    await driver.press('up');
    await driver.waitForText(new RegExp(`^${MARK}▸ 3 steps`, 'm'));
    await driver.press('enter');
    await driver.waitForText(new RegExp(`^${MARK}▾ 3 steps`, 'm'));
    await driver.press('down', 3);
    await driver.waitForText(new RegExp(`^${MARK} +✓ +\\$ Ran +pnpm test`, 'm'));
    await driver.press('enter');
    await driver.waitForText(/not ok 1 - greet adds a comma/);
    // The thought, opened to its text.
    await driver.press('up', 5);
    await driver.waitForText(new RegExp(`^${MARK}✻ Thought`, 'm'));
    await driver.press('right');
    await driver.waitForText(/^ {2}Then I will fix the greeting and run the tests again\.$/m);
    // Esc clears the focus; the turn is still on screen.
    await driver.press('esc');
    await driver.waitFor((lines) => !lines.some((line) => line.includes(MARK)), 'the focus to clear');
    await driver.waitForText(/esc background/);

    const lines = turnRows(await stopTurn(stack));
    const order = [
      /^✻ Thought (?:briefly|for \d+s) · Reading the project$/,
      /^ {2}I will look at the entry point/,
      /^▾ 3 steps\b/,
      /◎ Read +\S*src\/greet\.ts/,
      /\$ Ran +pnpm test/,
      /not ok 1 - greet adds a comma/,
      /^The greeting lacks a comma/,
      /^✓ ~ Edited +\S*src\/greet\.ts/,
      /^Now the tests again/,
      /◼ Stopped/,
    ];
    for (const pattern of order) {
      assert.equal(count(lines, pattern), 1, `${pattern} once:${shown(lines)}`);
    }
    const positions = order.map((pattern) => lines.findIndex((line) => pattern.test(line)));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes(MARK)), `the focus mark reached scrollback:\n${lines.join('\n')}`);
    assert.ok(!lines.some((line) => /esc background|↑↓ select/.test(line)), 'the status line is gone');
  });

  it('keeps working through a resize mid-turn: committed rows stay, nothing is lost', async () => {
    stack = await startStack({ cols: 100, rows: 40 });
    const { driver } = stack;
    await startTurn(stack);
    await driver.press('up', 2);
    await driver.press('enter');
    await driver.waitForText(new RegExp(`^${MARK}▾ 3 steps`, 'm'));
    await driver.resize(80, 30);
    await sleep(400);
    await driver.waitForText(/esc deselect/);
    // Still answers keys at the new size, and draws at it.
    await driver.press('enter');
    await driver.waitForText(new RegExp(`^${MARK}▸ 3 steps`, 'm'));
    await driver.waitFor((rows) => rows.every((row) => row.length <= 80), 'rows at the new width');
    await driver.resize(100, 40);
    await sleep(400);

    const lines = turnRows(await stopTurn(stack));
    for (const pattern of [/^✻ Thought/, /▸ 3 steps/, /^The greeting lacks a comma/, /✓ ~ Edited +\S*src\/greet\.ts/, /^Now the tests again/, /◼ Stopped/]) {
      assert.ok(count(lines, pattern) >= 1, `${pattern} is lost:\n${lines.join('\n')}`);
    }
    assert.equal(count(lines, /◼ Stopped/), 1);
    assert.ok(!lines.some((line) => /esc background|esc deselect|↑↓ select/.test(line)), `the status line left behind:\n${lines.join('\n')}`);
  });

  it('with ui.mouse on: a click toggles a row, and the terminal is out of mouse mode afterwards', async () => {
    stack = await startStack({ cols: 100, rows: 40, config: { ui: { mouse: true } } });
    const { driver } = stack;
    assert.equal(driver.terminal.modes.mouseTrackingMode, 'none');
    await startTurn(stack);
    await driver.waitFor(() => driver.terminal.modes.mouseTrackingMode === 'vt200', 'mouse reporting on');

    const rowOf = async (pattern: RegExp): Promise<number> => (await driver.lines()).findIndex((line) => pattern.test(line)) + 1;
    const click = (row: number) => driver.type(`\u001b[<0;8;${row}M\u001b[<0;8;${row}m`, { perCharDelayMs: 0 });
    await click(await rowOf(/^▸ 3 steps/));
    await driver.waitForText(/^▾ 3 steps/m);
    // The wheel does nothing; a click on its row again closes it.
    await driver.type(`\u001b[<64;8;5M\u001b[<65;8;5M`, { perCharDelayMs: 0 });
    await click(await rowOf(/^▾ 3 steps/));
    await driver.waitForText(/^▸ 3 steps/m);

    const lines = await stopTurn(stack);
    assert.equal(driver.terminal.modes.mouseTrackingMode, 'none', 'mouse reporting left on');
    // A click now is the terminal's: nothing reaches the shell's line as text.
    await driver.type(`\u001b[<0;8;3M\u001b[<0;8;3m`, { perCharDelayMs: 0 });
    await sleep(300);
    const screen = await driver.lines();
    const prompt = screen[lastPromptRow(screen)] ?? '';
    assert.equal(prompt.trimEnd(), '$', `a mouse report reached the shell: ${JSON.stringify(prompt)}`);
    assert.ok(!lines.some((line) => /\[<\d+;\d+;\d+[Mm]/.test(line)), 'a mouse report shows as text');
  });

  it('with ui.mouse on: Esc to the background turns it off too', async () => {
    stack = await startStack({ cols: 100, rows: 40, config: { ui: { mouse: true } } });
    const { driver } = stack;
    await startTurn(stack);
    await driver.waitFor(() => driver.terminal.modes.mouseTrackingMode === 'vt200', 'mouse reporting on');
    await driver.press('esc');
    await driver.waitForText('still working');
    await driver.waitFor(() => driver.terminal.modes.mouseTrackingMode === 'none', 'mouse reporting off');
  });
});
