import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ScenarioDriver } from '../tools/scenario.js';
import { writeScreenshot } from '../tools/screen.js';

const DEMO = fileURLToPath(new URL('../../scripts/ui-demo.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
/** Set to a directory to keep a screenshot of every run, for looking at by eye. */
const SCREENSHOTS = process.env.SHELLY_SCREENSHOTS;

interface DemoRun {
  /** Every row, scrollback included, trailing spaces and empty rows at the end trimmed. */
  readonly lines: string[];
  readonly raw: string;
}

interface DemoOptions {
  readonly cols?: number;
  readonly rows?: number;
  readonly speed?: number;
  readonly env?: Record<string, string>;
  /** Called while the demo runs, e.g. to resize the terminal. */
  readonly during?: (driver: ScenarioDriver) => Promise<void>;
}

/** Run the UI demo for one sequence in a pseudo-terminal attached to xterm.js, until it exits. */
const runDemo = async (name: string, { cols = 100, rows = 30, speed = 3, env = {}, during }: DemoOptions = {}): Promise<DemoRun> => {
  const driver = await ScenarioDriver.start({
    command: [process.execPath, '--experimental-ffi', '--no-warnings', '--import', TSX, DEMO, name, '--speed', String(speed)],
    cwd: process.cwd(),
    cols,
    rows,
    env: { SHELLY_DEMO_LINGER_MS: '0', ...env },
    waitForPrompt: false,
  });
  try {
    await during?.(driver);
    try {
      await driver.waitForExit({ timeoutMs: 30_000 });
    } catch {
      throw new Error(`demo ${name} did not finish. Screen:\n${await driver.screen()}`);
    }
    const lines = await driver.lines({ scrollback: true });
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    if (SCREENSHOTS) {
      mkdirSync(SCREENSHOTS, { recursive: true });
      const size = `${driver.terminal.cols}x${driver.terminal.rows}`;
      await writeScreenshot(driver.terminal, join(SCREENSHOTS, `e2e-${name}-${size}${env.NO_COLOR ? '-nocolor' : ''}`), { scrollback: true });
    }
    return { lines, raw: driver.raw() };
  } finally {
    await driver.close();
  }
};

/** The demo's closing note, which the shell prompt would replace. */
const contentLines = (run: DemoRun): string[] => run.lines.filter((line) => !line.startsWith('(demo over'));

const assertClean = (run: DemoRun): void => {
  for (const line of run.lines) {
    assert.ok(!/\[[0-9;?]*[A-Za-z]|\u001b|[\u0000-\u0008]/.test(line), `stray escape: ${JSON.stringify(line)}`);
    assert.ok(!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line), `spinner left behind: ${line}`);
    assert.ok(!line.includes('esc background'), `status line left behind: ${line}`);
  }
};

describe('UI demo in a real terminal', { timeout: 120_000 }, () => {
  it('plays a tool-heavy turn: rows in order, summary last', async () => {
    let live: string[] = [];
    const run = await runDemo('tool-heavy', {
      during: async (driver) => {
        // The thought streaming now: its latest heading over the last of its text.
        await driver.waitForText(/^✻ Choosing what to run first$/m, { timeoutMs: 15_000 });
        await driver.waitForText(/^ {2}.+ ▍$/m, { timeoutMs: 5_000 });
        live = await driver.lines();
      },
    });
    assertClean(run);
    const heading = live.findIndex((line) => line === '✻ Choosing what to run first');
    assert.match(live[heading + 1] ?? '', /^ {2}\S/, live.join('\n'));
    const lines = contentLines(run);
    assert.equal(lines[0], '~/acme-web $ :: run the tests and fix what fails');
    assert.ok(!lines.some((line) => line.includes('▍')), 'no live thought left behind');
    // The thought before the first command is in that command's bundle; the one before the answer text is on its own.
    const thoughts = lines.filter((line) => line.startsWith('✻'));
    assert.equal(thoughts.length, 1, lines.join('\n'));
    assert.match(thoughts[0]!, /^✻ Thought (?:briefly|for \d+s) · Deciding on the fix$/);
    const order = [
      /^▸ 1 step {2}ran pnpm · 1 failed +\d+\.\ds$/,
      /^ {3}✗ {2}\$ Ran {6}pnpm test +\d+\.\ds$/,
      /^▸ 3 steps {2}read Profile\.tsx, profile\.test\.ts · searched "fetchUser\(" +\d+\.\ds$/,
      thoughts[0]!,
      /^✓ ~ Edited {3}src\/pages\/Profile\.tsx +\+4 −1$/,
      /^▸ 4 steps {2}ran ls, pnpm · wrote NotFound\.tsx · edited profile\.test\.ts +\+24 −2 {3}\d+\.\ds$/,
      /^✓ 21s · 9 tools$/,
    ].map((pattern) => lines.findIndex((line) => (typeof pattern === 'string' ? line === pattern : pattern.test(line))));
    assert.ok(order.every((index) => index > 0), lines.join('\n'));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.equal(lines.at(-1), '✓ 21s · 9 tools');
    assert.ok(!lines.some((line) => /▾|so far/.test(line)), `a running bundle's header left behind:\n${lines.join('\n')}`);
  });

  it('streams a long answer past the bottom of a narrow screen into complete scrollback', async () => {
    const run = await runDemo('long-answer', { cols: 44, rows: 20, speed: 4 });
    assertClean(run);
    const lines = contentLines(run);
    const headings = lines.filter((line) => /^\d\. [A-Z]/.test(line));
    assert.deepEqual(headings, ['1. Caching', '2. Retries', '3. Timeouts', '4. Logging', '5. Metrics', '6. Tracing', '7. Rate limits', '8. Feature flags']);
    assert.ok(lines.length > 100, 'the answer scrolled into scrollback');
    assert.ok(lines.every((line) => line.length <= 44));
    assert.match(lines.at(-1)!, /^✓ \d+s$/);
  });

  it('keeps scrollback whole when the terminal is resized mid-stream', async () => {
    const run = await runDemo('long-answer', {
      cols: 100,
      rows: 30,
      speed: 3,
      during: async (driver) => {
        await driver.waitForText(/^3\. Timeouts/m, { timeoutMs: 15_000 });
        await driver.resize(140, 30);
      },
    });
    assertClean(run);
    const lines = contentLines(run);
    for (const heading of ['1. Caching', '4. Logging', '8. Feature flags']) {
      assert.equal(lines.filter((line) => line === heading).length, 1, `${heading} appears once`);
    }
    assert.equal(lines.filter((line) => line.startsWith('That is the whole layer')).length, 1);
  });

  it('answers permission prompts from the keyboard', async () => {
    const run = await runDemo('permission-flow', { cols: 80, rows: 24 });
    assertClean(run);
    const lines = contentLines(run);
    const folded = lines.findIndex((line) => /^▸ 2 steps {2}ran rm · deleted package-lock\.json · 1 rejected +\d+\.\ds$/.test(line));
    assert.ok(folded > 0, lines.join('\n'));
    assert.match(lines[folded + 1] ?? '', /^ {3}✗ {2}• Deleted {2}package-lock\.json +rejected$/);
    assert.ok(!lines.some((line) => line.includes('wants to')));
  });

  it('shows how a failed and a stopped turn ended', async () => {
    const failed = contentLines(await runDemo('error-turn', { cols: 80, rows: 24 }));
    const end = failed.findLastIndex((line) => line.startsWith('✗ '));
    assert.match(failed[end] ?? '', /^✗ claude-agent-acp exited unexpectedly \(code 1\): API connection lost · \d+s$/, failed.join('\n'));
    assert.match(failed[end + 1] ?? '', /^ {2}Try again, or check that .+ works on its own\.$/);
    assert.deepEqual(failed.slice(end + 2).filter((line) => line.trim() !== ''), [], 'nothing after the hint but the blank row');
    const stopped = contentLines(await runDemo('cancelled-turn', { cols: 80, rows: 24 }));
    assert.match(stopped.at(-1)!, /^◼ Stopped · \d+s$/);
    assert.ok(stopped.some((line) => /^◼ \+ Wrote {4}README\.md +stopped$/.test(line)), `the tool that never ran shows as stopped:\n${stopped.join('\n')}`);
  });

  it('prints a past exchange as history', async () => {
    const run = await runDemo('history', { cols: 80, rows: 30 });
    const lines = contentLines(run);
    assert.match(lines[1]!, /^── “why does the dev server start on 3001” · claude · 2h ago ─+$/);
    assert.match(lines[3]!, /^▸ 3 steps {2}read vite\.config\.ts · ran lsof · edited vite\.config\.ts +\+1 −1$/);
    assert.match(lines.at(-3)!, /^… \(\d+ more lines\)$/);
  });

  it('puts a fast-mode command on the input line, leaving no trace of the input', async () => {
    const run = await runDemo('fast-command', { cols: 80, rows: 12 });
    const lines = contentLines(run);
    assert.deepEqual(lines, ['~/acme-web $ find . -type f -size +100M -exec ls -lh {} +']);
  });

  it('prints a fast-mode answer below the echoed request', async () => {
    const lines = contentLines(await runDemo('fast-answer', { cols: 80, rows: 12 }));
    assert.equal(lines[0], '~/acme-web $ __ what does lsof -i :3000 show');
    assert.match(lines[1]!, /^It lists the processes with a network socket on port 3000/);
  });

  it('renders without colour under NO_COLOR', async () => {
    const run = await runDemo('markdown-showcase', { cols: 80, rows: 24, speed: 4, env: { NO_COLOR: '1' } });
    assertClean(run);
    assert.ok(!/\u001b\[[0-9;]*(?:3[0-7]|38;[25]|9[0-7])m/.test(run.raw.replace(/\u001b\[1;3[0-9]m/g, '')), 'a colour was written');
    assert.ok(contentLines(run).includes('Why the build failed'));
  });
});
