import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { loadFixture, timeline } from '../../../test/fixtures/thread-events/load.js';
import { EmulatedTerminal } from '../../../test/support/emulated-terminal.js';
import { eventually } from '../../../test/support/eventually.js';
import { playFixture } from '../../../test/support/play.js';
import type { ThreadEvent } from '../../protocol/schema.js';
import type { ColorDepth } from '../../render/sgr.js';
import { HeadlessRenderer } from '../headless-renderer.js';
import { AgentView, type AgentAction } from './agent-view.js';
import type { DiffLayoutSetting } from './diff-view.js';

const ECHO = '~/acme-web $ :: ';

interface Setup {
  readonly term: EmulatedTerminal;
  readonly view: AgentView;
  readonly actions: AgentAction[];
}

let current: AgentView | undefined;

/** The views' clock: real time, plus whatever a test skips ahead (to arm a permission prompt without waiting). */
let clockOffset = 0;
const clock = (): number => Date.now() + clockOffset;

const setup = async (cols: number, rows: number, prompt: string, depth: ColorDepth = 'ansi256', diffLayout?: DiffLayoutSetting): Promise<Setup> => {
  const term = new EmulatedTerminal(cols, rows);
  term.write(`${ECHO}${prompt}\r\n`);
  const view = new AgentView(term, depth, { agentName: 'claude', cwd: '/home/dev/acme-web', home: '/home/dev', now: clock, ...(diffLayout ? { diffLayout } : {}) });
  current = view;
  const actions: AgentAction[] = [];
  view.onAction((action) => actions.push(action));
  view.start(await term.cursor());
  return { term, view, actions };
};

const play = async (name: string, cols: number, rows: number, depth: ColorDepth = 'ansi256', speed = 25, diffLayout?: DiffLayoutSetting) => {
  const fixture = loadFixture(name);
  const context = await setup(cols, rows, fixture.prompt, depth, diffLayout);
  await playFixture(context.view, fixture, speed);
  await context.view.finish();
  return context;
};

const indexesOf = (lines: string[], pattern: RegExp): number[] =>
  lines.flatMap((line, index) => (pattern.test(line) ? [index] : []));

let seq = 1000;
const event = (partial: Record<string, unknown>): ThreadEvent => ({ seq: ++seq, turnId: 't1', ...partial }) as ThreadEvent;
const permissionRequest = event({
  type: 'permission.requested',
  requestId: 'p1',
  toolCallId: null,
  title: 'Run `make`',
  options: [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
});

describe('AgentView', { timeout: 30_000 }, () => {
  afterEach(() => {
    current?.destroy();
    current = undefined;
  });

  it('moves a long streamed answer into scrollback whole, in order, once', async () => {
    const { term } = await play('long-answer', 44, 20);
    const lines = await term.logicalLines();
    const headings = indexesOf(lines, /^\d\. [A-Z]/);
    assert.equal(headings.length, 8, lines.join('\n'));
    assert.deepEqual(headings, [...headings].sort((a, b) => a - b));
    assert.equal(indexesOf(lines, /^That is the whole layer/).length, 1);
    assert.equal(indexesOf(lines, /^│ export const \w+Config = load/).length, 8, 'every code block is complete');
    assert.match(lines.at(-1) ?? '', /^✓ \d+s$/);
    assert.deepEqual(await term.cursor(), { row: 20, col: 1 }, 'the cursor waits on a fresh line below everything');
  });

  it('commits steps with their detail and bundles folded, in order, and the summary last', async () => {
    const { term } = await play('tool-heavy', 100, 30);
    const lines = await term.allLines();
    const expected = [
      /^▸ 1 step {2}ran pnpm · 1 failed +\d+\.\ds$/,
      /^ {3}✗ {2}\$ Ran {6}pnpm test +\d+\.\ds/,
      /^ {6}❯ src\/profile\/profile\.test\.ts \(4 tests \| 1 failed\)/,
      /^▸ 3 steps {2}read Profile\.tsx, profile\.test\.ts · searched "fetchUser\(" +\d+\.\ds$/,
      /^· Context compacted: 48k tokens → 12k$/,
      /^✓ ~ Edited {3}src\/pages\/Profile\.tsx +\+4 −1$/,
      /^▸ 4 steps {2}ran ls, pnpm · wrote NotFound\.tsx · edited profile\.test\.ts +\+24 −2 {3}\d+\.\ds$/,
      /^! Settings\.tsx also calls fetchUser\(\) without a check; not changed\.$/,
      /^✓ 21s · 9 tools$/,
    ];
    const positions = expected.map((pattern) => lines.findIndex((line) => pattern.test(line)));
    assert.ok(positions.every((position) => position >= 0), `missing rows:\n${lines.join('\n')}`);
    assert.ok(!lines.some((line) => /name: 'Ada'|Nobody has the id/.test(line)), `a folded bundle's edits reached scrollback:\n${lines.join('\n')}`);
    assert.ok(!lines.some((line) => /return <NotFound id=\{id\} \/>|TypeError: Cannot read/.test(line)), `a finished step's details reached scrollback:\n${lines.join('\n')}`);
    assert.ok(!lines.some((line) => /Planning the fix/.test(line)), `a thought in a bundle reached scrollback on its own:\n${lines.join('\n')}`);
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'rows are in event order');
    assert.equal(lines[0], `${ECHO}run the tests and fix what fails`, 'the echoed request is untouched');
    assert.ok(!lines.some((line) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)), 'no spinner is left behind');
    assert.ok(!lines.some((line) => line.includes('esc background')), 'the status line is gone');
  });

  it('never leaves escape sequences or control characters on screen', async () => {
    for (const name of ['markdown-showcase', 'error-turn']) {
      const { term } = await play(name, 72, 24);
      for (const line of await term.allLines()) {
        assert.ok(!/\[[0-9;]*m|\u001b|[\u0000-\u0008]/.test(line), `stray escape in ${name}: ${JSON.stringify(line)}`);
      }
    }
  });

  it('writes no colours without colour support, and 16 colours at most in ansi16', async () => {
    const plain = await play('tool-heavy', 80, 24, 'none');
    assert.ok(!/\u001b\[[0-9;]*(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])[;m]/.test(plain.term.output().replace(/\u001b\[0m/g, '')), 'a colour was written');
    current?.destroy();
    const sixteen = await play('tool-heavy', 80, 24, 'ansi16');
    assert.ok(!/\u001b\[[0-9;]*[34]8;[25];/.test(sixteen.term.output()), 'an extended colour was written');
    assert.ok(!/\u001b\[(?:\d+;)*(?:4[0-7]|10[0-7])[;m]/.test(sixteen.term.output()), 'a diff tint was painted as a base colour');
  });

  it('commits each finished thought outside a bundle as one row, in order with tools and text', async () => {
    const { term } = await play('tool-heavy', 100, 30);
    const lines = await term.allLines();
    const rows = [
      /^▸ 1 step {2}ran pnpm/,
      /^One test fails/,
      /^· Context compacted/,
      /^✻ Thought (?:briefly|for \d+s) · Deciding on the fix$/,
      /^✓ ~ Edited {3}src\/pages\/Profile\.tsx/,
    ];
    const positions = rows.map((pattern) => lines.findIndex((line) => pattern.test(line)));
    assert.ok(positions.every((position) => position >= 0), `missing rows:\n${lines.join('\n')}`);
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'rows are in event order');
    assert.equal(lines.filter((line) => line.startsWith('✻')).length, 1, 'one row per thought, the one before a tool in its bundle; the blank one left nothing');
    assert.ok(!lines.some((line) => line.includes('▍')), 'no live thought is left behind');
  });

  it('shows a thought live, its latest heading over its last lines, then commits it as one row', async () => {
    let now = Date.now();
    const term = new EmulatedTerminal(60, 16);
    term.write(`${ECHO}q\r\n`);
    const view = new AgentView(term, 'ansi256', { agentName: 'claude', cwd: '/home/dev/acme-web', home: '/home/dev', now: () => now });
    current = view;
    view.start(await term.cursor());
    view.apply(event({ type: 'turn.started', text: 'q', at: now }));
    view.apply(event({ type: 'message.chunk', messageId: 'th', kind: 'thought', text: '**Planning the site**\n\nPlain HTML will do.\n\n' }));
    view.apply(event({ type: 'message.chunk', messageId: 'th', kind: 'thought', text: '**Designing the widgets**\n\nThe decoder has to light up the opcode bits as the instruction leaves the IR, so the top four bits can be matched.' }));
    const live = await eventually(() => term.screen(), (screen) => screen.some((line) => line.includes('▍')));
    const heading = live.findIndex((line) => line.trimEnd() === '✻ Designing the widgets');
    assert.ok(heading >= 0, live.join('\n'));
    assert.match(live[heading + 1] ?? '', /^ {2}\S/);
    assert.match(live[heading + 2]?.trimEnd() ?? '', /^ {2}.*matched\. ▍$/);
    assert.ok(live.some((line) => line.includes('Thinking')), 'the status line is unchanged');

    now += 14_200;
    view.apply(event({ type: 'message.chunk', messageId: 'm', kind: 'text', text: 'Here it is.' }));
    view.apply(event({ type: 'turn.ended', stopReason: 'end_turn', error: null, durationMs: 15_000 }));
    await view.finish();
    assert.deepEqual((await term.allLines()).slice(1), ['✻ Thought for 14s · Planning the site', '', 'Here it is.', '', '✓ 15s']);
  });

  it('tints diffs at 256 colours, in the layout asked for', async () => {
    /** The fixture's turn up to its edit on its own, done: the edit shows its diff until the turn moves on. */
    const untilEdit = async (diffLayout?: DiffLayoutSetting) => {
      const fixture = loadFixture('tool-heavy');
      const context = await setup(100, 30, fixture.prompt, 'ansi256', diffLayout);
      for (const action of timeline(fixture, { speed: 1 })) {
        if (action.type !== 'event') {
          continue;
        }
        context.view.apply(action.event);
        if (action.event.type === 'tool.updated' && action.event.tool.id === 'tc5' && action.event.tool.status === 'completed') {
          break;
        }
      }
      const row = (lines: string[]) => lines.find((line) => line.includes('return <ProfileCard user={user} />'));
      const lines = await eventually(() => context.term.screen(), (screen) => row(screen) !== undefined);
      return { ...context, row: row(lines), lines };
    };
    const unified = await untilEdit();
    assert.match(unified.term.output(), /\u001b\[[0-9;]*48;5;\d+m/, 'a tinted row');
    assert.match(unified.row ?? '', /^ {2}40 - {3}return <ProfileCard/, unified.lines.join('\n'));
    current?.destroy();
    const split = await untilEdit('split');
    assert.match(split.row ?? '', /^ {3}40 - +return <ProfileCard user=\{user\} \/>; +│ 43 \+ +return <ProfileCard user=\{user\} showEmai/, split.lines.join('\n'));
  });

  it('draws a live edit again when Tab switches the layout', async () => {
    const { term, view } = await setup(140, 30, 'fix it');
    view.apply(event({ type: 'turn.started', text: 'fix it', at: clock() }));
    view.apply(event({
      type: 'tool.updated',
      tool: {
        id: 'e1', title: 'Edit /home/dev/acme-web/a.ts', kind: 'edit', status: 'in_progress', locations: [],
        content: [{ type: 'diff', path: '/home/dev/acme-web/a.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }],
      },
    }));
    assert.equal(view.effectiveDiffLayout, 'split', 'auto at 140 columns');
    const isSplit = (lines: string[]): boolean => lines.some((line) => /^ {4}1 - const a = 1; +│ {2}1 \+ const a = 2;/.test(line));
    const split = await eventually(() => term.allLines(), isSplit);
    assert.ok(isSplit(split), split.join('\n'));
    assert.ok(split.some((line) => line.includes('tab unified')), `the status line offers the switch:\n${split.join('\n')}`);
    assert.equal(view.handleInput('\t'), true, 'Tab is the view\'s while an edit is on screen');
    assert.equal(view.diffLayout, 'unified');
    const isUnified = (lines: string[]): boolean =>
      lines.some((line) => /^ {3}1 \+ const a = 2;$/.test(line.trimEnd())) && !lines.some((line) => line.includes('│'));
    const unified = await eventually(() => term.allLines(), isUnified);
    assert.ok(isUnified(unified), unified.join('\n'));
    assert.equal(view.toggleDiffLayout(), 'split', 'and back');
  });

  it('answers a permission prompt from the keyboard and folds the answer into its tool', async () => {
    // Slow enough that each key comes more than PROMPT_ARM_MS after its prompt, as a person's would.
    const { term, actions } = await play('permission-flow', 80, 24, 'ansi256', 4);
    assert.deepEqual(actions, [
      { type: 'answer', requestId: 'p1', optionId: 'allow' },
      { type: 'answer', requestId: 'p2', optionId: 'reject' },
    ]);
    const lines = await term.allLines();
    // Both steps are one bundle; the rejected one stays in sight under it.
    const folded = lines.findIndex((line) => /^▸ 2 steps {2}ran rm · deleted package-lock\.json · 1 rejected +\d+\.\ds$/.test(line));
    assert.ok(folded >= 0, lines.join('\n'));
    assert.match(lines[folded + 1]?.trimEnd() ?? '', /^ {3}✗ {2}• Deleted {2}package-lock\.json +rejected$/);
    assert.ok(!lines.some((line) => line.includes('wants to')), 'the prompt collapsed');
  });

  it('maps keys to permission answers: digits, y, n, esc, and arrows with enter', async () => {
    // One key per read, as typed.
    const cases: Array<[string[], string | null]> = [[['2'], 'always'], [['y'], 'once'], [['n'], 'no'], [['\u001b'], 'no'], [['\u001b[C', '\u001b[C', '\r'], 'no'], [['\t', '\r'], 'always']];
    for (const [keys, optionId] of cases) {
      const { view, actions } = await promptOnScreen();
      for (const key of keys) {
        assert.equal(view.handleInput(key), true);
      }
      const answered = await eventually(() => actions, (list) => list.length > 0);
      assert.deepEqual(answered, [{ type: 'answer', requestId: 'p1', optionId }], `keys ${JSON.stringify(keys)}`);
      view.destroy();
    }
  });

  it('answers null when rejecting a prompt that offers no reject option', async () => {
    const { view, actions } = await promptOnScreen(event({ ...permissionRequest, options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }] }));
    view.handleInput('n');
    assert.deepEqual(actions, [{ type: 'answer', requestId: 'p1', optionId: null }]);
  });

  it('stops on ctrl-c, showing Stopping… until the turn ends', async () => {
    const { term, view, actions } = await setup(80, 12, 'q');
    view.apply(event({ type: 'turn.started', text: 'q', at: Date.now() }));
    view.apply(event({ type: 'message.chunk', messageId: 'm', kind: 'text', text: 'Partial answer' }));
    assert.equal(view.handleInput('\u0003'), true);
    assert.deepEqual(actions, [{ type: 'cancel' }]);
    await waitFor(async () => (await term.screen()).some((line) => line.includes('Stopping…')), term);
    view.apply(event({ type: 'turn.ended', stopReason: 'cancelled', error: null, durationMs: 2000 }));
    await view.finish();
    const lines = await term.allLines();
    assert.deepEqual(lines.slice(1), ['Partial answer', '', '◼ Stopped · 2s']);
  });

  it('goes to the background on esc: one note, then the terminal is free', async () => {
    const { term, view, actions } = await setup(80, 12, 'q');
    view.apply(event({ type: 'turn.started', text: 'q', at: Date.now() }));
    view.apply(event({ type: 'tool.updated', tool: { id: 'a', title: 'ls', kind: 'execute', status: 'in_progress', locations: [], content: [] } }));
    await waitFor(async () => (await term.screen()).some((line) => line.includes('Running ls')), term);
    assert.equal(view.handleInput('\u001b'), true);
    // A lone escape waits a moment for the rest of a split escape sequence.
    assert.deepEqual(await eventually(() => actions, (list) => list.length > 0), [{ type: 'background' }]);
    view.apply(event({ type: 'message.chunk', messageId: 'm', kind: 'text', text: 'ignored' }));
    await view.finish();
    const lines = await term.allLines();
    assert.deepEqual(lines.slice(1), ['↳ claude is still working · :: then enter to see']);
    assert.deepEqual(await term.cursor(), { row: 3, col: 1 });
    assert.equal(view.handleInput('x'), false, 'keys go back to the shell');
  });

  it('draws a turn that ended before it knew where to start', async () => {
    const term = new EmulatedTerminal(80, 12);
    term.write(`${ECHO}q\r\n`);
    const view = new AgentView(term, 'ansi256', { agentName: 'claude', cwd: '/home/dev/acme-web', home: '/home/dev', now: clock });
    current = view;
    view.apply(event({ type: 'turn.started', text: 'q', at: Date.now() }));
    view.apply(event({ type: 'message.chunk', messageId: 'm', kind: 'text', text: 'Quick.' }));
    view.apply(event({ type: 'turn.ended', stopReason: 'end_turn', error: null, durationMs: 1000 }));
    const finished = view.finish();
    view.start(await term.cursor());
    await finished;
    assert.deepEqual((await term.allLines()).slice(1), ['Quick.', '', '✓ 1s']);
  });

  it('leaves ordinary typing alone while a turn runs', async () => {
    const { view } = await setup(80, 12, 'q');
    assert.equal(view.handleInput('ls'), false);
  });

  it('frees its renderer when a turn finishes or goes to the background, turn after turn', async () => {
    const before = HeadlessRenderer.liveCount;
    for (let turn = 0; turn < 50; turn++) {
      const { view } = await setup(80, 12, `q${turn}`);
      view.apply(event({ type: 'turn.started', text: 'q', at: Date.now() }));
      view.apply(event({ type: 'message.chunk', messageId: `m${turn}`, kind: 'text', text: 'An **answer**.' }));
      if (turn % 2 === 0) {
        view.apply(event({ type: 'turn.ended', stopReason: 'end_turn', error: null, durationMs: 5 }));
        await view.finish();
      } else {
        view.handleInput('\u001b');
        // A lone Esc acts once it is clear no escape sequence follows.
        for (let waited = 0; waited < 1000 && HeadlessRenderer.liveCount !== before; waited += 10) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      assert.equal(HeadlessRenderer.liveCount, before, `turn ${turn} left a renderer behind`);
    }
  });

  it('keeps render stats: frames counted, first paint and frame cost measured', async () => {
    // Structure only: the timing bounds live in scripts/ui-perf-check.ts, outside the default suite.
    const { view } = await play('long-answer', 100, 30);
    const stats = view.renderStats;
    assert.ok(stats.frames > 0);
    assert.ok(stats.firstPaintMs >= 0);
    assert.ok(stats.averageFrameMs > 0);
  });
});

/** A view with a permission prompt that has been on screen long enough to take keys. */
const promptOnScreen = async (request: ThreadEvent = permissionRequest) => {
  const context = await setup(80, 24, 'q');
  context.view.apply(event({ type: 'turn.started', text: 'q', at: Date.now() }));
  context.view.apply(request);
  await waitFor(async () => (await context.term.screen()).some((line) => line.includes('wants to')), context.term);
  // Past the prompt's arming delay, on the views' clock rather than by waiting.
  clockOffset += 400;
  return context;
};

const waitFor = async (predicate: () => Promise<boolean>, term: EmulatedTerminal): Promise<void> => {
  // A generous deadline: frames land later on a loaded machine, never sooner.
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out; screen:\n${(await term.screen()).join('\n')}`);
};
