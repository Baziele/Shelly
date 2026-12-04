import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { EmulatedTerminal } from '../../../test/support/emulated-terminal.js';
import { eventually } from '../../../test/support/eventually.js';
import type { ThreadEvent } from '../../protocol/schema.js';
import type { ColorDepth } from '../../render/sgr.js';
import { AgentView, planCommit, type AgentAction, type CommitPiece } from './agent-view.js';
import { FOCUS_MARK } from './focus-row.js';

/*
 * A turn's finished pieces stay on screen while they fit, so the user can
 * open and close them; they reach scrollback as they are when they no
 * longer fit, or when the turn ends.
 */

const KEYS = { up: '\u001b[A', down: '\u001b[B', right: '\u001b[C', left: '\u001b[D', enter: '\r', esc: '\u001b' } as const;
const MOUSE_ON = '\u001b[?1000h\u001b[?1006h';
const MOUSE_OFF = '\u001b[?1006l\u001b[?1000l';

let seq = 0;
const event = (partial: Record<string, unknown>): ThreadEvent => ({ seq: ++seq, turnId: 't1', ...partial }) as ThreadEvent;
const thought = (id: string, text: string) => event({ type: 'message.chunk', messageId: id, kind: 'thought', text });
const text = (id: string, body: string) => event({ type: 'message.chunk', messageId: id, kind: 'text', text: body });
const tool = (id: string, title: string, status = 'completed', kind = 'read', content: unknown[] = []) =>
  event({ type: 'tool.updated', tool: { id, title, kind, status, locations: [], content } });
const ended = () => event({ type: 'turn.ended', stopReason: 'end_turn', error: null, durationMs: 1000 });

let current: AgentView | undefined;
afterEach(() => {
  current?.destroy();
  current = undefined;
});

const setup = async (cols: number, rows: number, options: { depth?: ColorDepth; mouse?: boolean } = {}) => {
  const term = new EmulatedTerminal(cols, rows);
  term.write('$ :: do it\r\n');
  const view = new AgentView(term, options.depth ?? 'ansi256', { agentName: 'claude', cwd: '/w', home: '/h', ...(options.mouse ? { mouse: true } : {}) });
  current = view;
  const actions: AgentAction[] = [];
  view.onAction((action) => actions.push(action));
  view.start(await term.cursor());
  view.apply(event({ type: 'turn.started', text: 'do it', at: Date.now() }));
  return { term, view, actions };
};

/** A thought, a bundle of two reads, an answer, and an edit on its own: four pieces, three that open and close. */
const playTurn = (view: AgentView): void => {
  view.apply(thought('th1', '**Planning the change**\n\nI should read both files first.\n\nThen edit the second.'));
  view.apply(tool('r1', 'Read src/a.ts'));
  view.apply(tool('r2', 'Read src/b.ts'));
  view.apply(text('m1', 'Both read. Editing b now.'));
  view.apply(tool('e1', 'Edit src/b.ts', 'completed', 'edit', [{ type: 'diff', path: '/w/src/b.ts', oldText: 'a\nb\n', newText: 'a\nc\n' }]));
  view.apply(text('m2', 'Done editing.'));
};

const screenHas = (term: EmulatedTerminal, pattern: RegExp) => eventually(() => term.screen(), (lines) => lines.some((line) => pattern.test(line)));
const statusLine = async (term: EmulatedTerminal): Promise<string> => (await term.screen()).find((line) => /esc|\^c/.test(line)) ?? '';
const key = (view: AgentView, name: keyof typeof KEYS): boolean => view.handleInput(KEYS[name]);
/** Press Esc: a lone ESC waits briefly for the rest of a sequence. */
const escape = async (view: AgentView): Promise<void> => {
  key(view, 'esc');
  await new Promise((resolve) => setTimeout(resolve, 80));
};
const count = (lines: readonly string[], pattern: RegExp): number => lines.filter((line) => pattern.test(line)).length;

describe('planCommit', () => {
  const piece = (bottom: number, options: Partial<CommitPiece> = {}): CommitPiece =>
    ({ bottom, final: true, count: 1, split: undefined, foldable: false, ...options });

  it('commits final pieces before the first foldable one at once, and keeps the rest while they fit', () => {
    const pieces = [piece(2), piece(4), piece(6, { foldable: true }), piece(9)];
    assert.deepEqual(planCommit(pieces, 12, 20, false), { end: 4, pieces: 2, blocks: 2, split: undefined });
  });

  it('commits the oldest only as far as it takes to fit, never past one not final', () => {
    const pieces = [piece(3, { foldable: true }), piece(6, { foldable: true }), piece(9), piece(12, { final: false })];
    assert.equal(planCommit(pieces, 14, 11, false).end, 3, 'three rows over: the first piece goes');
    assert.equal(planCommit(pieces, 14, 8, false).end, 6, 'six rows over: two go');
    assert.equal(planCommit(pieces, 14, 1, false).end, 9, 'never the one still running');
    assert.equal(planCommit(pieces, 14, 14, false).end, 0, 'it all fits: nothing goes');
  });

  it('commits every final piece once the turn is over', () => {
    const pieces = [piece(3, { foldable: true }), piece(6), piece(9, { final: false })];
    assert.deepEqual(planCommit(pieces, 11, 40, true), { end: 6, pieces: 2, blocks: 2, split: undefined });
  });

  it('cuts a streaming message only where it does not fit, or with nothing to open before it', () => {
    const split = { row: 7, byteOffset: 30 };
    const streaming = piece(10, { final: false, split });
    assert.equal(planCommit([piece(2), streaming], 12, 40, false).end, 7, 'nothing to open: the finished part goes');
    assert.equal(planCommit([piece(2, { foldable: true }), streaming], 12, 40, false).end, 0, 'it fits: it stays');
    assert.equal(planCommit([piece(2, { foldable: true }), streaming], 12, 6, false).end, 7, 'it does not: all of the finished part goes');
  });
});

describe('AgentView: opening and closing while the turn runs', { timeout: 30_000 }, () => {
  it('keeps finished pieces live, and opens and closes them from the keyboard', async () => {
    const { term, view } = await setup(100, 40);
    playTurn(view);
    await screenHas(term, /Done editing/);
    assert.equal(count(await term.allLines(), /^▸ 2 steps/), 1);
    assert.ok(view.liveRowCount > 10, 'the finished pieces are still in the live region');
    assert.match(await statusLine(term), /↑↓ select · tab split · esc background · \^c stop/);
    assert.equal(count(await term.screen(), new RegExp(FOCUS_MARK)), 0, 'no focus at first');

    // ↑ focuses the newest piece (the edit), then the bundle.
    assert.equal(key(view, 'up'), true);
    await screenHas(term, new RegExp(`^${FOCUS_MARK}✓ ~ Edited`));
    assert.match(await statusLine(term), /⏎ close · tab split · esc deselect/);
    key(view, 'up');
    await screenHas(term, new RegExp(`^${FOCUS_MARK}▸ 2 steps`));
    assert.match(await statusLine(term), /⏎ open/);

    // ⏎ unfolds it; ↓ goes to its steps; ⏎ opens a step; ← closes it, then the bundle.
    key(view, 'enter');
    await screenHas(term, new RegExp(`^${FOCUS_MARK}▾ 2 steps`));
    assert.equal(count(await term.screen(), /◎ Read +src\/[ab]\.ts/), 2);
    key(view, 'down');
    await screenHas(term, new RegExp(`^${FOCUS_MARK} +✓ +◎ Read +src/a\\.ts`));
    assert.doesNotMatch(await statusLine(term), /⏎/, 'a read with nothing to show does not open');
    const rows = view.liveRowCount;
    key(view, 'enter');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(view.liveRowCount, rows);
    key(view, 'left');
    key(view, 'left');
    await screenHas(term, new RegExp(`^${FOCUS_MARK}▸ 2 steps`));

    // The thought opens to its whole text.
    key(view, 'up');
    key(view, 'right');
    await screenHas(term, /^ {2}I should read both files first\.$/);
    const lines = await term.screen();
    assert.equal(lines[lines.findIndex((line) => line.includes('I should read')) + 1], '', 'paragraphs keep a blank row between them');

    // A step on its own folds to its row.
    key(view, 'down');
    key(view, 'down');
    key(view, 'enter');
    await eventually(() => term.screen(), (screen) => !screen.some((line) => /^\s+\d+ [-+] /.test(line)));
    assert.ok(!(await term.screen()).some((line) => /^\s+\d+ [-+] /.test(line)), 'the diff is gone');
    assert.doesNotMatch(await statusLine(term), /tab split/, 'no diff on screen to switch');
  });

  it('commits every piece once, in the state it was left in, when the turn ends', async () => {
    const { term, view } = await setup(100, 40);
    playTurn(view);
    await screenHas(term, /Done editing/);
    key(view, 'up');
    key(view, 'up');
    key(view, 'enter');
    await screenHas(term, /▾ 2 steps/);
    view.apply(ended());
    await view.finish();
    const lines = await term.allLines();
    const order = [/^✻ Thought/, /^▾ 2 steps\b/, /◎ Read +src\/a\.ts/, /◎ Read +src\/b\.ts/, /^Both read/, /^✓ ~ Edited/, /^Done editing/, /^✓ 1s · 3 tools$/];
    for (const pattern of order) {
      assert.equal(count(lines, pattern), 1, `${pattern} once:\n${lines.join('\n')}`);
    }
    const positions = order.map((pattern) => lines.findIndex((line) => pattern.test(line)));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes(FOCUS_MARK)), 'the focus mark never reaches scrollback');
    assert.ok(!lines.some((line) => /esc background|esc deselect/.test(line)), 'the status line is gone');
  });

  it('commits the oldest pieces when the turn outgrows the screen, moving the focus off them', async () => {
    const { term, view } = await setup(100, 16);
    view.apply(thought('th1', '**First idea**\n\nSomething.'));
    view.apply(tool('r1', 'Read src/a.ts'));
    view.apply(tool('r2', 'Read src/b.ts'));
    view.apply(text('m1', 'Next.'));
    await screenHas(term, /^Next\.$/);
    // Focus the oldest piece, the thought.
    key(view, 'up');
    key(view, 'up');
    await screenHas(term, new RegExp(`^${FOCUS_MARK}✻ Thought`));
    // Enough more to outgrow 14 live rows: the thought goes to scrollback, the focus to the bundle.
    for (let index = 0; index < 4; index++) {
      view.apply(text(`m${index + 2}`, `Paragraph ${index}.`));
      view.apply(tool(`x${index}`, `Read src/x${index}.ts`, 'completed'));
    }
    view.apply(text('m9', 'Still going.'));
    await screenHas(term, /^Still going\.$/);
    await screenHas(term, new RegExp(`^${FOCUS_MARK}▸ 2 steps`));
    const all = await term.allLines();
    assert.equal(count(all, /✻ Thought/), 1);
    assert.ok(!all.find((line) => line.includes('✻ Thought'))!.includes(FOCUS_MARK), 'it went without the mark');
    assert.ok(view.liveRowCount <= 14);
    view.apply(ended());
    await view.finish();
    const lines = await term.allLines();
    for (const pattern of [/✻ Thought/, /▸ 2 steps/, /^Next\.$/, /^Paragraph 0\.$/, /^Paragraph 3\.$/, /Read +src\/x3\.ts/, /^Still going\.$/]) {
      assert.equal(count(lines, pattern), 1, `${pattern} once:\n${lines.join('\n')}`);
    }
  });

  it('Esc clears the focus first; the next Esc backgrounds the turn, committing what is final as it is', async () => {
    const { term, view, actions } = await setup(100, 40);
    playTurn(view);
    view.apply(tool('run', 'sleep 60', 'in_progress', 'execute'));
    await screenHas(term, /Running sleep/);
    key(view, 'up');
    key(view, 'up');
    key(view, 'enter');
    await screenHas(term, new RegExp(`^${FOCUS_MARK}▾ 2 steps`));
    await escape(view);
    await eventually(() => term.screen(), (lines) => !lines.some((line) => line.includes(FOCUS_MARK)));
    assert.deepEqual(actions, []);
    assert.match(await statusLine(term), /esc background/);
    await escape(view);
    assert.deepEqual(actions, [{ type: 'background' }]);
    const lines = await term.allLines();
    assert.equal(count(lines, /^▾ 2 steps\b/), 1, lines.join('\n'));
    assert.equal(count(lines, /^Done editing/), 1);
    assert.ok(!lines.some((line) => /sleep 60/.test(line)), 'what still runs is not committed');
  });

  it('leaves arrows and Enter to the shell when nothing opens or closes', async () => {
    const { term, view } = await setup(100, 30);
    view.apply(text('m1', 'Just text.'));
    await screenHas(term, /Just text/);
    assert.equal(key(view, 'up'), false);
    assert.equal(key(view, 'enter'), false);
    assert.doesNotMatch(await statusLine(term), /select/);
  });

  it('shows at most 20 rows of an opened thought, then how many more', async () => {
    const { term, view } = await setup(100, 40);
    view.apply(thought('th1', Array.from({ length: 30 }, (_, index) => `Line ${index} of the thought.`).join('\n')));
    view.apply(text('m1', 'After.'));
    await screenHas(term, /^After\.$/);
    key(view, 'up');
    key(view, 'enter');
    await screenHas(term, /^ {2}… 10 more lines$/);
    const lines = await term.screen();
    assert.equal(count(lines, /^ {2}Line \d+ of the thought\.$/), 20);
  });
});

describe('AgentView: the mouse', { timeout: 30_000 }, () => {
  const mouseMode = (term: EmulatedTerminal): string => term.terminal.modes.mouseTrackingMode;
  const rowOf = async (term: EmulatedTerminal, pattern: RegExp): Promise<number> => (await term.screen()).findIndex((line) => pattern.test(line)) + 1;

  it('is not reported without the setting', async () => {
    const { term, view } = await setup(100, 30);
    playTurn(view);
    await screenHas(term, /Done editing/);
    assert.equal(mouseMode(term), 'none');
    assert.ok(!term.output().includes(MOUSE_ON));
  });

  it('toggles a row on a click, takes every report, and ignores the wheel and clicks elsewhere', async () => {
    const { term, view } = await setup(100, 40, { mouse: true });
    await term.flush();
    assert.equal(mouseMode(term), 'vt200');
    playTurn(view);
    await screenHas(term, /Done editing/);
    const row = await rowOf(term, /^▸ 2 steps/);
    assert.equal(view.handleInput(`\u001b[<0;10;${row}M`), true);
    assert.equal(view.handleInput(`\u001b[<0;10;${row}m`), true, 'the release is taken too');
    await screenHas(term, /^▾ 2 steps/);
    assert.equal(count(await term.screen(), new RegExp(FOCUS_MARK)), 0, 'a click does not move the focus');
    // The wheel, other buttons and a row that opens nothing change nothing.
    const message = await rowOf(term, /^Both read/);
    for (const report of [`\u001b[<64;10;${row}M`, `\u001b[<65;10;${row}M`, `\u001b[<2;10;${row}M`, `\u001b[<0;10;${message}M`]) {
      assert.equal(view.handleInput(report), true);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(count(await term.screen(), /^▾ 2 steps/), 1);
    // A step row opens its details.
    const step = await rowOf(term, /◎ Read +src\/a\.ts/);
    view.handleInput(`\u001b[<0;10;${step}M`);
    await eventually(() => term.screen(), (lines) => lines.findIndex((line) => /◎ Read +src\/b\.ts/.test(line)) > step);
    // A report split across reads is put together; one with keys around it leaves the keys.
    view.handleInput(`\u001b[<0;10;`);
    assert.equal(view.handleInput(`${row}M`), true);
    await screenHas(term, /^▸ 2 steps/);
  });

  it('finds the row clicked after a resize, by asking where the cursor is', async () => {
    const { term, view } = await setup(100, 40, { mouse: true });
    playTurn(view);
    await screenHas(term, /Done editing/);
    term.resize(90, 40);
    await view.relayout();
    await eventually(() => term.screen(), (lines) => lines.some((line) => /^▸ 2 steps/.test(line) && line.length <= 90));
    await new Promise((resolve) => setTimeout(resolve, 100));
    view.handleInput(`\u001b[<0;10;${await rowOf(term, /^▸ 2 steps/)}M`);
    await screenHas(term, /^▾ 2 steps/);
  });

  for (const [ending, end] of [
    ['the turn ends', async (view: AgentView) => {
      view.apply(ended());
      await view.finish();
    }],
    ['the view finishes without an end (a dropped connection)', (view: AgentView) => view.finish()],
    ['the turn is sent to the background', async (view: AgentView) => escape(view)],
    ['the view is torn down', (view: AgentView) => view.destroy()],
  ] as const) {
    it(`is off once ${ending}`, async () => {
      const { term, view } = await setup(100, 30, { mouse: true });
      playTurn(view);
      await screenHas(term, /Done editing/);
      await end(view);
      await term.flush();
      assert.equal(mouseMode(term), 'none');
      assert.ok(term.output().lastIndexOf(MOUSE_OFF) > term.output().lastIndexOf(MOUSE_ON));
    });
  }

  it('asks a terminal that never answers where the cursor is once per resize, not every frame', async () => {
    const term = new EmulatedTerminal(100, 40);
    let asked = 0;
    const host = Object.assign(Object.create(term) as EmulatedTerminal, {
      queryCursorPosition: () => {
        asked++;
        return Promise.reject(new Error('no answer'));
      },
    });
    const view = new AgentView(host, 'ansi256', { agentName: 'claude', cwd: '/w', home: '/h', mouse: true });
    current = view;
    view.start({ row: 1, col: 1 });
    view.apply(event({ type: 'turn.started', text: 'do it', at: Date.now() }));
    playTurn(view);
    await screenHas(term, /Done editing/);
    term.resize(90, 40);
    await view.relayout();
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(asked, 1, 'asked again after no answer');
    term.resize(80, 40);
    await view.relayout();
    await eventually(() => Promise.resolve(asked), (n) => n === 2);
  });

  it('is turned off when torn down even if the output fails as the last rows are written', async () => {
    const term = new EmulatedTerminal(100, 30);
    const calls: boolean[] = [];
    let broken = false;
    const host = Object.assign(Object.create(term) as EmulatedTerminal, {
      setMouseReporting: (on: boolean) => calls.push(on),
      write: (data: string) => {
        if (broken) {
          throw new Error('EPIPE');
        }
        term.write(data);
      },
    });
    const view = new AgentView(host, 'ansi256', { agentName: 'claude', cwd: '/w', home: '/h', mouse: true });
    current = view;
    view.start({ row: 1, col: 1 });
    view.apply(event({ type: 'turn.started', text: 'do it', at: Date.now() }));
    playTurn(view);
    await screenHas(term, /Done editing/);
    broken = true;
    assert.doesNotThrow(() => view.destroy());
    assert.deepEqual(calls, [true, false]);
  });

  it('is turned on and off through the host when it can', async () => {
    const term = new EmulatedTerminal(100, 30);
    const calls: boolean[] = [];
    const host = Object.assign(Object.create(term) as EmulatedTerminal, { setMouseReporting: (on: boolean) => calls.push(on) });
    const view = new AgentView(host, 'ansi256', { agentName: 'claude', cwd: '/w', home: '/h', mouse: true });
    current = view;
    view.start({ row: 1, col: 1 });
    view.destroy();
    assert.deepEqual(calls, [true, false]);
    assert.ok(!term.output().includes(MOUSE_ON));
  });
});
