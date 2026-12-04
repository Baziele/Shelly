import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ToolCall } from '../../protocol/schema.js';
import { Bundle, MAX_LIVE_STEPS } from './bundle.js';
import { lineText, lineWidth, type Line } from './lines.js';
import { resolveColors, STEP, SYNTAX } from './palette.js';
import { formatStep, formatStepRow, highlightCommand, searchOf, stepTime, type StepContext } from './steps.js';
import type { ThoughtBlock, ToolBlock } from './turn-model.js';

const CWD = '/home/dev/app';

let keys = 0;
/** A tool block that ran from `start` to `end` (ms); not final while `end` is undefined. */
const step = (tool: Partial<ToolCall> & Pick<ToolCall, 'title' | 'kind'>, times: { start?: number; end?: number } = { start: 0, end: 400 }, extra: Partial<ToolBlock> = {}): ToolBlock => {
  const status = tool.status ?? (times.end === undefined ? 'in_progress' : 'completed');
  return {
    kind: 'tool',
    key: `k${keys++}`,
    tool: { id: `t${keys}`, locations: [], content: [], ...tool, status },
    final: status === 'completed' || status === 'failed',
    stopped: false,
    seenAt: times.start ?? 0,
    runningAt: times.start ?? 0,
    endedAt: times.end,
    version: 0,
    ...extra,
  };
};

const context = (width: number, now = 10_000): StepContext => ({ cwd: CWD, home: '/home/dev', width, agentName: 'claude', spinner: '⠋', now });
const text = (lines: readonly Line[]): string[] => lines.map((line) => lineText(line).trimEnd());

const run = (command: string, times?: { start?: number; end?: number }, output = '') =>
  step({ title: `\`${command}\``, kind: 'execute', content: output ? [{ type: 'text', text: output, truncated: false }] : [] }, times);
const read = (path: string, lines = 38) =>
  step({ title: `Read ${CWD}/${path}`, kind: 'read', locations: [{ path: `${CWD}/${path}`, line: 1 }], content: [{ type: 'text', text: Array.from({ length: lines }, (_, index) => `line ${index}`).join('\n'), truncated: false }] });
const write = (path: string, body: string, times?: { start?: number; end?: number }) =>
  step({ title: `Write ${CWD}/${path}`, kind: 'edit', locations: [{ path: `${CWD}/${path}`, line: null }], content: [{ type: 'diff', path: `${CWD}/${path}`, oldText: null, newText: body, truncated: false }] }, times);
const edit = (path: string, oldText: string, newText: string) =>
  step({ title: `Edit ${CWD}/${path}`, kind: 'edit', locations: [{ path: `${CWD}/${path}`, line: 10 }], content: [{ type: 'diff', path: `${CWD}/${path}`, oldText, newText, truncated: false }] });
const search = (pattern: string, where: string, output: string) =>
  step({ title: `grep -n "${pattern}" ${CWD}/${where}`, kind: 'search', content: [{ type: 'text', text: output, truncated: false }] });
/** A thought from `start` for `ms` (still streaming when `ms` is undefined). */
const thought = (text: string, start: number, ms?: number): ThoughtBlock => ({
  kind: 'thought', key: `k${keys++}`, messageId: `th${keys}`, text, startedAt: start, durationMs: ms, final: ms !== undefined, version: 0,
});
const lines = (count: number, prefix = 'const x') => Array.from({ length: count }, (_, index) => `${prefix}${index} = ${index};`).join('\n');

describe('steps', () => {
  it('say what each tool did: verb, target and what it came to', () => {
    const rows = [
      run('pnpm test --filter profile'),
      read('src/pages/Profile.tsx'),
      write('src/pages/NotFound.tsx', lines(16)),
      edit('src/a.ts', 'a\nb\nc\n', 'a\nB\nc\nd\ne\nf\ng\n'),
      search('fetchUser(', 'src', 'src/a.ts:1\nsrc/b.ts:2\nsrc/c.ts:3\nsrc/d.ts:4'),
      step({ title: 'Create task: tidy up', kind: 'think' }),
    ].map((block) => lineText(formatStepRow(block, context(80))));
    assert.deepEqual(rows, [
      '✓ $ Ran      pnpm test --filter profile                                     0.4s',
      '✓ ◎ Read     src/pages/Profile.tsx                                      38 lines',
      '✓ + Wrote    src/pages/NotFound.tsx                                          +16',
      '✓ ~ Edited   src/a.ts                                                      +5 −1',
      '✓ ⌕ Searched fetchUser( in src                                         4 matches',
      '✓ • Create task: tidy up                                                    0.4s',
    ]);
  });

  it('colour a command like shell: the command, its flags, its strings', () => {
    const [command, , flag, , pattern] = highlightCommand('grep -rn "fetchUser("');
    assert.equal(command?.text, 'grep');
    assert.ok(command?.bold && command.fg === SYNTAX.function.fg);
    assert.equal(flag?.fg, SYNTAX.number.fg);
    assert.equal(pattern?.text, '"fetchUser("');
    assert.equal(pattern?.fg, SYNTAX.string.fg);
    const piped = highlightCommand('FOO=1 make && ./run.sh -v').filter((segment) => segment.bold).map((segment) => segment.text);
    assert.deepEqual(piped, ['make', './run.sh'], 'each command of a list, not its variables');
  });

  it('read a search from Claude Code\'s titles', () => {
    assert.deepEqual(searchOf('grep -n --include="*.ts" "ISA\\[" js/'), { pattern: 'ISA[', path: 'js/' });
    assert.deepEqual(searchOf('Find `src` `**/*.test.ts`'), { pattern: '**/*.test.ts', path: 'src' });
    assert.deepEqual(searchOf('Search "acp spec"'), { pattern: 'acp spec' });
    assert.equal(searchOf('Grep'), undefined);
  });

  it('show time in tenths under ten seconds, then whole', () => {
    assert.deepEqual([stepTime(0), stepTime(420), stepTime(9_990), stepTime(37_400), stepTime(64_000)], ['0.0s', '0.4s', '9.9s', '37s', '1m 04s']);
  });

  it('keep a step on its own with its details, as before bundles', () => {
    const rows = text(formatStep(run('make', { start: 0, end: 1200 }, 'cc a.c\ncc b.c\nld app'), context(60)));
    assert.deepEqual(rows, ['✓ $ Ran      make                                       1.2s', '  │ cc a.c', '  │ cc b.c', '  │ ld app']);
  });

  it('say how a step waits, runs, stops or was rejected', () => {
    const waiting = step({ title: '`rm -rf dist`', kind: 'execute', status: 'pending' }, { start: 0 });
    const running = run('sleep 5', { start: 1000 });
    const stopped = run('sleep 5', { start: 1000, end: 2000 }, '');
    const rejected = step({ title: 'Delete /home/dev/app/x', kind: 'delete', status: 'failed' }, { start: 0, end: 10 }, { permission: 'reject_once' });
    const rows = [waiting, running, { ...stopped, stopped: true }, rejected].map((block) => lineText(formatStepRow(block, context(50))));
    assert.deepEqual(rows, [
      '○ $ Ran      rm -rf dist',
      '⠋ $ Ran      sleep 5                          9.0s',
      '◼ $ Ran      sleep 5                       stopped',
      '✗ • Deleted  x                            rejected',
    ]);
  });
});

describe('a bundle, folded', () => {
  const cpuBundle = (): Bundle => new Bundle([
    run('mkdir -p site/js', { start: 0, end: 200 }),
    read('package.json'),
    write('site/js/isa.js', lines(46), { start: 1000, end: 8000 }),
    write('site/style.css', lines(180), { start: 8000, end: 29000 }),
    write('site/index.html', lines(46), { start: 29000, end: 37000 }),
  ], false);

  it('says what it did in words, with the totals and time at the right', () => {
    const [row, ...rest] = text(cpuBundle().folded(context(100)));
    assert.equal(row, '▸ 5 steps  ran mkdir · read package.json · wrote isa.js, style.css, index.html            +272   37s');
    assert.deepEqual(rest, []);
  });

  it('groups by verb in the order verbs first appear, names each thing once', () => {
    const bundle = new Bundle([
      edit('src/a.ts', 'a\n', 'b\n'),
      run('pnpm test'),
      edit('src/b.ts', 'a\n', 'b\n'),
      edit('src/a.ts', 'b\n', 'c\n'),
      run('pnpm lint --fix'),
      search('TODO', 'src', 'x'),
      step({ title: 'Load skill: docs', kind: 'other' }),
    ], false);
    assert.equal(lineText(bundle.summary(context(200))), 'edited a.ts, b.ts · ran pnpm · searched "TODO" · Load skill: docs');
    const separators = bundle.summary(context(200)).filter((segment) => segment.text === ' · ');
    assert.ok(separators.every((segment) => segment.fg === STEP.faint && segment.tone === 'muted'), 'faint separators, muted below 256 colours');
  });

  it('cuts the summary with … to fit, keeping totals and time; then gives them up on narrow screens', () => {
    for (const width of [40, 50, 64, 80, 120]) {
      const [row] = cpuBundle().folded(context(width));
      assert.ok(lineWidth(row!) <= width, `${width}: ${lineText(row!)}`);
      if (width < 100) {
        assert.match(lineText(row!), /…/, `${width}: cut`);
      }
    }
    assert.match(lineText(cpuBundle().folded(context(64))[0]!), /^▸ 5 steps {2}ran mkdir · read package\.json · wrote is… {2}\+272 {3}37s$/);
    assert.equal(lineText(cpuBundle().folded(context(40))[0]!), '▸ 5 steps  ran mkdir · read…  +272   37s');
    const big = new Bundle([write('a.ts', lines(12_345), { start: 0, end: 64_000 }), edit('b.ts', lines(6_789), '')], false);
    assert.equal(lineText(big.folded(context(40))[0]!), '▸ 2 steps  wrote a.ts · edited …  1m 04s', 'the totals give way first');
  });

  it('omits the totals when nothing was changed', () => {
    const [row] = text(new Bundle([read('a.ts'), read('b.ts')], false).folded(context(60)));
    assert.equal(row, '▸ 2 steps  read a.ts, b.ts                              0.4s');
  });

  it('fits names with wide characters', () => {
    const bundle = new Bundle([read('文档/说明书.md'), read('文档/目录.md'), write('文档/新的文件名称很长很长.md', 'x')], false);
    for (const width of [40, 41, 57, 100]) {
      for (const line of bundle.folded(context(width))) {
        assert.ok(lineWidth(line) <= width, `${width}: ${lineText(line)}`);
      }
    }
  });

  it('never hides a failure: it is counted in red and its row and error follow', () => {
    const failed = step({ title: '`./deploy.sh staging`', kind: 'execute', status: 'failed', content: [{ type: 'text', text: 'building\nError: no credentials for staging\nexit 1', truncated: false }] }, { start: 0, end: 3000 });
    const bundle = new Bundle([read('deploy.yml'), failed, read('.env')], false);
    const rows = bundle.folded(context(80));
    assert.deepEqual(text(rows), [
      '▸ 3 steps  read deploy.yml, .env · ran deploy.sh · 1 failed                 3.0s',
      '   ✗  $ Ran      ./deploy.sh staging                                     3.0s',
      '      Error: no credentials for staging',
    ]);
    const note = rows[0]!.find((segment) => segment.text === ' · 1 failed');
    assert.equal(note?.tone, 'error');
    assert.equal(rows[2]!.find((segment) => segment.text.startsWith('Error'))?.tone, 'error');
  });

  it('shows no times when none are known, as in history', () => {
    const untimed = { ...context(100), untimed: true };
    assert.equal(text(cpuBundle().folded(untimed))[0], '▸ 5 steps  ran mkdir · read package.json · wrote isa.js, style.css, index.html                  +272');
    assert.equal(text(new Bundle([read('a.ts'), read('b.ts')], false).folded({ ...context(60), untimed: true }))[0], '▸ 2 steps  read a.ts, b.ts');
    const rows = [run('pnpm test'), run('pnpm lint', { start: 0, end: undefined }), step({ title: 'Load skill: docs', kind: 'other' }), read('a.ts')]
      .map((block) => lineText(formatStepRow(block, { ...context(60), untimed: true })).trimEnd());
    assert.deepEqual(rows, [
      '✓ $ Ran      pnpm test',
      '⠋ $ Ran      pnpm lint',
      '✓ • Load skill: docs',
      '✓ ◎ Read     a.ts                                   38 lines',
    ]);
  });
});

describe('a bundle, unfolded while it runs', () => {
  it('shows a header with what it came to so far, and each step on a panel', () => {
    const bundle = new Bundle([read('css/style.css', 180), write('js/widgets.js', lines(312), { start: 2000 })], true);
    const rows = bundle.unfolded(context(90, 50_000));
    assert.deepEqual(text(rows), [
      '▾ 2 steps so far                                                                +312   50s',
      '   ✓  ◎ Read     css/style.css                                                180 lines',
      '   ⠋  + Wrote    js/widgets.js                                                312 lines',
      '      310  const x309 = 309;',
      '      311  const x310 = 310;',
      '      312  const x311 = 311;',
    ]);
    assert.ok(rows[1]!.slice(1).every((segment) => segment.bg === STEP.panel), 'steps sit on the panel');
    assert.ok(rows[3]!.slice(1).every((segment) => segment.bg === STEP.panelDeep), 'what it writes on the deeper one');
    assert.ok(rows.slice(1).every((row) => lineWidth(row) <= 88), 'the panel keeps two cells clear of the right edge');
  });

  it('shows a running command\'s last lines of output, and a failed step\'s error', () => {
    const failed = step({ title: 'Read /home/dev/app/.env', kind: 'read', status: 'failed', content: [{ type: 'text', text: 'ENOENT: no such file', truncated: false }] });
    const bundle = new Bundle([failed, run('pnpm test', { start: 0 }, 'one\ntwo\nthree\nfour\n')], true);
    assert.deepEqual(text(bundle.unfolded(context(60))).slice(1), [
      '   ✗  ◎ Read     .env',
      '      ENOENT: no such file',
      '   ⠋  $ Ran      pnpm test                            10s',
      '      two',
      '      three',
      '      four',
    ]);
  });

  it('keeps a long run short: its last steps, the earlier ones counted', () => {
    const steps = Array.from({ length: MAX_LIVE_STEPS + 3 }, (_, index) => read(`f${index}.ts`));
    const rows = text(new Bundle(steps, true).unfolded(context(60)));
    assert.equal(rows.length, 1 + 1 + MAX_LIVE_STEPS);
    assert.equal(rows[1], '    ⋯ 3 earlier steps');
    assert.match(rows.at(-1)!, /f10\.ts/);
  });

  it('opens one step to its details', () => {
    const bundle = new Bundle([read('a.ts'), edit('src/a.ts', 'a\nb\n', 'a\nc\n')], false);
    const rows = text(bundle.unfolded(context(80), 1));
    assert.equal(rows[0], '▾ 2 steps                                                           +1 −1   0.4s');
    assert.ok(rows.some((row) => /^ {4}11 - b$/.test(row)) && rows.some((row) => /^ {4}11 \+ c$/.test(row)), rows.join('\n'));
  });

  it('fits every row from 40 columns up', () => {
    const bundle = new Bundle([run('pnpm --filter "@acme/web" test -- --reporter=verbose', { start: 0 }, 'a very long line of output that will not fit at all in a narrow terminal'), write('src/文件.ts', lines(40), { start: 0 })], true);
    for (let width = 40; width <= 160; width += 7) {
      for (const line of bundle.unfolded(context(width))) {
        assert.ok(lineWidth(line) <= width, `${width}: ${lineText(line)}`);
      }
    }
  });
});

describe('a bundle with thoughts between its steps', () => {
  const mixed = (running = false): Bundle => new Bundle([
    thought('**Looking around**\n\nFirst the files.', 0, 2000),
    run('ls', { start: 2000, end: 2400 }),
    thought('**Checking the tests**\n\nThen the test run.', 2400, 3000),
    read('a.ts'),
    thought('**Wrapping up**\n\nAll good.', 6000, 1500),
  ], running);

  it('counts its tool calls and says what they did; its time spans every step, thoughts too', () => {
    const [row, ...rest] = text(mixed().folded(context(80)));
    assert.equal(row, '▸ 2 steps  ran ls · read a.ts                                               7.5s');
    assert.deepEqual(rest, []);
    assert.equal(text(new Bundle([thought('**Hm**', 0, 1000), run('ls', { start: 1000, end: 1200 })], false).folded(context(40)))[0], '▸ 1 step  ran ls                    1.2s');
  });

  it('lists a finished thought as its row among the steps, in order, and opens it to its text', () => {
    const bundle = mixed();
    const { lines: rows, stepRows } = bundle.unfoldedLayout(context(80));
    assert.deepEqual(text(rows), [
      '▾ 2 steps                                                                   7.5s',
      '      ✻ Thought for 2s · Looking around',
      '   ✓  $ Ran      ls                                                      0.4s',
      '      ✻ Thought for 3s · Checking the tests',
      '   ✓  ◎ Read     a.ts                                                38 lines',
      '      ✻ Thought for 1s · Wrapping up',
    ]);
    assert.deepEqual(stepRows, [1, 2, 3, 4, 5]);
    assert.deepEqual(bundle.shownSteps, [0, 1, 2, 3, 4]);
    assert.ok(rows[1]!.slice(1).every((segment) => segment.bg === STEP.panel), 'a thought sits on the panel');
    const glyph = rows[1]!.find((segment) => segment.text.startsWith('✻'));
    assert.equal(glyph?.tone, 'accent');
    assert.equal(rows[1]!.find((segment) => segment.text === 'Looking around')?.tone, 'muted');

    const open = text(bundle.unfolded(context(80), 2));
    assert.deepEqual(open.slice(3, 6), ['      ✻ Thought for 3s · Checking the tests', '        Then the test run.', '   ✓  ◎ Read     a.ts                                                38 lines']);
  });

  it('shows a thought streaming in a running bundle live, and gives it no focus', () => {
    const bundle = new Bundle([run('ls', { start: 0, end: 400 }), thought('**Reading the output**\n\nThe listing has three files', 400)], true);
    const { lines: rows, stepRows } = bundle.unfoldedLayout({ ...context(60, 2400), tick: 0, colorDepth: 'truecolor' });
    assert.deepEqual(text(rows), [
      '▾ 1 step so far                                         2.4s',
      '   ✓  $ Ran      ls                                  0.4s',
      '      ✻ Reading the output',
      '        The listing has three files ▍',
    ]);
    assert.deepEqual(stepRows, [1, -1]);
    assert.deepEqual(bundle.shownSteps, [0], 'nothing to open on a thought still streaming');
  });

  it('fits every row from 40 columns up', () => {
    for (let width = 40; width <= 120; width += 9) {
      for (const line of [...mixed(true).unfolded(context(width), 2), ...mixed().folded(context(width))]) {
        assert.ok(lineWidth(line) <= width, `${width}: ${lineText(line)}`);
      }
    }
  });
});

describe('step colours at each depth', () => {
  const rows = new Bundle([read('a.ts'), run('make -j4', { start: 0 })], true).unfolded(context(60));
  const glyph = rows[1]!.find((segment) => segment.text === '◎')!;
  const flag = rows[2]!.find((segment) => segment.text === '-j4')!;

  it('keeps explicit colours in truecolor and 256 colours', () => {
    assert.deepEqual(resolveColors(glyph, 'truecolor').fg, STEP.read);
    assert.equal(resolveColors(glyph, 'truecolor').bg, STEP.panel);
    assert.equal(resolveColors(glyph, 'ansi256').bg, 233, 'the panel as its palette entry');
  });

  it('falls back to tones on 16 colours, dropping the panels', () => {
    assert.deepEqual(resolveColors(glyph, 'ansi16'), { fg: undefined, bg: undefined });
    assert.equal(glyph.tone, 'fast');
    assert.equal(flag.tone, 'warning');
  });

  it('draws nothing in colour without colour', () => {
    for (const segment of rows.flat()) {
      assert.deepEqual(resolveColors(segment, 'none'), { fg: undefined, bg: undefined });
    }
  });
});
