import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import xterm from '@xterm/headless';
import { LiveRegion, rowsNeeded, type PaintRow } from './live-region.js';
import { displayWidth } from './text-width.js';
import { DEFAULT_COLOR } from './sgr.js';
import { useModernWidths } from '../../test/tools/unicode.js';

const row = (text: string): PaintRow => [{ text, width: displayWidth(text), style: { fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, attributes: 0 } }];
const rows = (...texts: string[]): PaintRow[] => texts.map(row);

/**
 * An emulated terminal: everything written lands in xterm.js (its headless
 * engine, not a model of it), scrollback included. How its resizes compare
 * with other terminals: see test/support/emulated-terminal.ts.
 */
const emulate = (cols: number, height: number, { reflow = true, cursorLine = false }: { reflow?: boolean; cursorLine?: boolean } = {}) => {
  // xterm.js does not reflow in its (deprecated) Windows mode. `cursorLine`: rewrap the cursor's line
  // too, as VTE and iTerm2 do (xterm.js leaves it by default).
  const terminal = new xterm.Terminal({
    cols, rows: height, allowProposedApi: true, scrollback: 1000,
    ...(reflow ? { reflowCursorLine: cursorLine } : { windowsMode: true }),
  });
  // Wide characters as modern terminals (and Shelly) measure them.
  useModernWidths(terminal);
  let written = '';
  const screen = {
    get size() {
      return { cols: terminal.cols, rows: terminal.rows };
    },
    write: (data: string) => {
      written += data;
      terminal.write(data);
    },
  };
  const flush = () => new Promise<void>((resolve) => terminal.write('', resolve));
  const lines = async (): Promise<string[]> => {
    await flush();
    const buffer = terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true) ?? '');
  };
  const visible = async (): Promise<string[]> => {
    await flush();
    const buffer = terminal.buffer.active;
    return Array.from({ length: height }, (_, index) => buffer.getLine(buffer.viewportY + index)?.translateToString(true) ?? '');
  };
  const cursor = async () => {
    await flush();
    return { row: terminal.buffer.active.cursorY + 1, col: terminal.buffer.active.cursorX + 1 };
  };
  return { terminal, screen, flush, lines, visible, cursor, written: () => written, reset: () => { written = ''; } };
};

describe('LiveRegion', () => {
  it('commits rows as lines and repaints the live region below them', async () => {
    const term = emulate(20, 6);
    term.screen.write('$ :: hi\r\n');
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start(await term.cursor());

    region.update([], rows('working'));
    assert.deepEqual((await term.visible()).slice(0, 3), ['$ :: hi', 'working', '']);

    region.update(rows('answer one'), rows('working 2'));
    assert.deepEqual((await term.visible()).slice(0, 4), ['$ :: hi', 'answer one', 'working 2', '']);
    assert.deepEqual(await term.cursor(), { row: 3, col: 1 }, 'cursor parks on the live region');
  });

  it('scrolls committed rows into scrollback, whole and in order, at the bottom of the screen', async () => {
    const term = emulate(20, 5);
    term.screen.write('$ :: go\r\n');
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start(await term.cursor());

    for (let index = 1; index <= 12; index++) {
      region.update(rows(`line ${index}`), rows('status a', 'status b'));
    }
    const all = await term.lines();
    const expected = ['$ :: go', ...Array.from({ length: 12 }, (_, index) => `line ${index + 1}`), 'status a', 'status b'];
    assert.deepEqual(all.filter((line) => line !== ''), expected);
    assert.deepEqual((await term.visible()).slice(-2), ['status a', 'status b']);
  });

  it('shows the tail of a live region taller than the screen allows', async () => {
    const term = emulate(20, 5);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 2 });
    region.start({ row: 1, col: 1 });
    region.update([], rows('a', 'b', 'c', 'd', 'e', 'f'));
    assert.deepEqual(await term.visible(), ['d', 'e', 'f', '', '']);
  });

  it('grows past the bottom by scrolling, without losing rows above', async () => {
    const term = emulate(20, 4);
    term.screen.write('one\r\ntwo\r\nthree\r\n');
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start(await term.cursor());
    region.update([], rows('x', 'y', 'z'));
    assert.deepEqual(await term.visible(), ['three', 'x', 'y', 'z']);
    assert.deepEqual((await term.lines()).slice(0, 2), ['one', 'two']);
  });

  it('rewrites only rows that changed', async () => {
    const term = emulate(20, 6);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update([], rows('same', 'old'));
    term.reset();
    region.update([], rows('same', 'new'));
    assert.ok(!term.written().includes('same'), 'unchanged row was rewritten');
    assert.ok(term.written().includes('new'));
  });

  it('erases rows the live region no longer uses', async () => {
    const term = emulate(20, 6);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update([], rows('a', 'b', 'c'));
    region.update([], rows('a'));
    assert.deepEqual((await term.visible()).slice(0, 3), ['a', '', '']);
  });

  it('starts on the next row when the cursor is mid-line', async () => {
    const term = emulate(20, 3);
    term.screen.write('\r\n\r\n$ :: hi');
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start(await term.cursor());
    region.update([], rows('out'));
    assert.deepEqual(await term.visible(), ['', '$ :: hi', 'out']);
  });

  it('leaves the cursor on a fresh line below everything when finished', async () => {
    const term = emulate(20, 6);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update(rows('kept'), rows('live 1', 'live 2'));
    region.finish();
    assert.deepEqual((await term.visible()).slice(0, 3), ['kept', '', '']);
    assert.deepEqual(await term.cursor(), { row: 2, col: 1 });
    assert.ok(term.written().endsWith('\u001b[?25h\u001b[?2026l'), 'cursor shown again');
  });

  it('clears the live region where it is and repaints it after relayout(), asking the terminal nothing', async () => {
    const term = emulate(40, 10);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    region.update(rows('committed'), rows('live 1', 'live 2', 'status'));
    region.relayout();
    region.update([], rows('after'));
    const visible = await term.visible();
    assert.deepEqual(visible.slice(0, 3), ['committed', 'after', ''], visible.join('\n'));
    assert.ok(!term.written().includes('6n'), 'asked the terminal something');
  });

  it('clears and repaints after relayout() in one synchronized update, begun and ended once each', async () => {
    const term = emulate(40, 10);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    region.update(rows('committed'), rows('live 1', 'live 2', 'status'));
    const before = term.written().length;
    region.relayout();
    assert.equal(term.written().length, before, 'relayout() wrote on its own: the region would show empty until the repaint');
    region.update([], rows('after'));
    const repaint = term.written().slice(before);
    assert.match(repaint, /^\u001b\[\?2026h.*\u001b\[2A\r.*\u001b\[J.*after.*\u001b\[\?2026l$/su);
    region.finish();
    const all = term.written();
    assert.equal(all.split('\u001b[?2026h').length, all.split('\u001b[?2026l').length, 'begins and ends do not match');
  });

  it('keeps a full-width row intact', async () => {
    const term = emulate(10, 4);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update(rows('0123456789'), rows('abcdefghij'));
    assert.deepEqual((await term.visible()).slice(0, 3), ['0123456789', 'abcdefghij', '']);
  });

  it('writes a line feed for each committed row and none for a repaint', async () => {
    // A terminal that keeps its history as the last N lines it was sent (T3 Code's replays its last
    // 5,000) must not see a spinner as lines: the user's history would be gone in a minute or two.
    const term = emulate(30, 6);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    let committed = 0;
    for (let tick = 0; tick < 200; tick++) {
      const commit = tick % 20 === 0 ? rows(`line ${tick}`) : [];
      committed += commit.length;
      const growing = Array.from({ length: 1 + (tick % 4) }, (_, index) => `body ${index}`);
      region.update(commit, rows(`${'⠋⠙⠹⠸'[tick % 4]} running`, ...growing, `status ${tick}`));
    }
    region.finish();
    assert.equal(term.written().split('\n').length - 1, committed);
    const all = (await term.lines()).filter((line) => line !== '');
    assert.deepEqual(all, Array.from({ length: 10 }, (_, index) => `line ${index * 20}`), 'committed rows, whole and in order');
  });

  it('repaints a changed top row without writing the unchanged rows below it again', async () => {
    const term = emulate(30, 8);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update([], rows('⠋ make build', 'output line', '⠋ Running · 1s'));
    term.reset();
    region.update([], rows('⠙ make build', 'output line', '⠙ Running · 1s'));
    assert.ok(!term.written().includes('output line'), 'the unchanged row was written again');
    assert.deepEqual((await term.visible()).slice(0, 4), ['⠙ make build', 'output line', '⠙ Running · 1s', '']);
    assert.deepEqual(await term.cursor(), { row: 3, col: 1 }, 'parked on the last live row');
  });

  it('matches a plain rewrite through random commits, growth and shrinking at the bottom of the screen', async () => {
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % below;
    };
    for (let round = 0; round < 20; round++) {
      const term = emulate(24, 7);
      term.screen.write('$ history\r\n'.repeat(10));
      const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
      region.start(await term.cursor());
      const expected = Array.from({ length: 10 }, () => '$ history');
      let live: string[] = [];
      for (let step = 0; step < 40; step++) {
        const commit = random(3) === 0 ? Array.from({ length: 1 + random(3) }, () => `c${round}.${step}.${random(100)}`) : [];
        expected.push(...commit);
        // Each live row either keeps its text or takes new text; the region grows, shrinks or empties.
        live = Array.from({ length: random(7) }, (_, index) => (live[index] !== undefined && random(2) === 0 ? live[index]! : `l${step}.${index}.${random(1000)}`));
        region.update(rows(...commit), rows(...live));
        const shown = live.slice(-region.maxLiveRows);
        // Every row in order, with no blank row between them: committed rows, then the live ones.
        const all = await term.lines();
        const end = all.findLastIndex((line) => line !== '') + 1;
        assert.deepEqual(all.slice(0, end), [...expected, ...shown], `round ${round}, step ${step}`);
      }
    }
  });

  it('writes the rows after the parked one below it when the region grows', async () => {
    const term = emulate(20, 8);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    region.update([], rows('a', 'b'));
    region.update([], rows('a', 'b', 'c', 'd'));
    assert.deepEqual((await term.visible()).slice(0, 5), ['a', 'b', 'c', 'd', '']);
  });
});

/**
 * The terminal's rows joined back into the lines that were written (rows it
 * wrapped itself belong together), each row as far as the screen shows it
 * (xterm.js's non-reflowing mode keeps cells past a narrowed width, out of sight).
 */
const logicalLines = (terminal: xterm.Terminal): string[] => {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index++) {
    const line = buffer.getLine(index);
    const text = (line?.translateToString(true, 0, terminal.cols) ?? '').trimEnd();
    if (line?.isWrapped && lines.length > 0) {
      lines[lines.length - 1] += text;
    } else {
      lines.push(text);
    }
  }
  while (lines.length > 0 && lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
};

describe('LiveRegion: which live row is on a screen row', () => {
  /** Every live row is found on the screen row the terminal shows it on. */
  const check = async (term: ReturnType<typeof emulate>, region: LiveRegion, live: readonly string[], label: string): Promise<void> => {
    const visible = await term.visible();
    live.forEach((text, index) => {
      const at = visible.indexOf(text);
      assert.ok(at >= 0, `${label}: ${text} is not on screen`);
      assert.equal(region.liveRowAt(at + 1), index, `${label}: ${text}`);
    });
    const cursor = await term.cursor();
    assert.equal(region.liveRowAt(cursor.row), live.length - 1, `${label}: the parked row`);
  };

  it('follows the region as it grows, shrinks, commits and scrolls at the bottom of the screen', async () => {
    const term = emulate(20, 8);
    term.screen.write('$ one\r\n$ two\r\n$ :: go');
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start(await term.cursor());
    const steps: Array<[commit: string[], live: string[]]> = [
      [[], ['l0', 'l1']],
      [[], ['l0', 'l1', 'l2', 'l3']],
      [['c0'], ['l1', 'l2', 'l3', 'l4', 'l5']],
      [[], ['l1', 'l2']],
      [['c1', 'c2', 'c3'], ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']],
      [[], ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']],
      // Shrinks while at the bottom of the screen, then grows back into the rows it left.
      [[], ['m0', 'm1', 'm2']],
      [[], ['m0']],
      [[], ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']],
      [['m0', 'm1'], ['m2', 'm3']],
    ];
    for (const [index, [commit, live]] of steps.entries()) {
      region.update(rows(...commit), rows(...live));
      await check(term, region, live, `step ${index}`);
    }
    assert.equal(region.liveRowAt(0), undefined);
    assert.equal(region.liveRowAt(100), undefined);
  });

  it('does not know after a resize until told where the cursor is, and only for where it is now', async () => {
    const term = emulate(20, 8);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    region.update([], rows('a', 'b', 'c'));
    assert.equal(region.positionKnown, true);
    term.terminal.resize(15, 8);
    region.relayout();
    assert.equal(region.positionKnown, false);
    region.update([], rows('a', 'b', 'c'));
    assert.equal(region.liveRowAt(1), undefined);
    const stale = region.moveCount;
    region.update([], rows('a', 'b', 'c', 'd'));
    region.setParkedRow((await term.cursor()).row - 1, stale);
    assert.equal(region.positionKnown, false, 'an answer from before the region moved is not taken');
    region.setParkedRow((await term.cursor()).row, region.moveCount);
    await check(term, region, ['a', 'b', 'c', 'd'], 'told');
  });

  it('knows nothing once finished', async () => {
    const term = emulate(20, 8);
    const region = new LiveRegion(term.screen, 'truecolor');
    region.start({ row: 1, col: 1 });
    region.update([], rows('a'));
    region.finish();
    assert.equal(region.liveRowAt(1), undefined);
  });
});

describe('LiveRegion through a resize', () => {
  /*
   * The invariants, in a terminal that rewraps rows and in one that does
   * not, with and without an update written for the old width reaching the
   * terminal after the resize:
   * - every committed line stays, exactly as written, in order;
   * - nothing is lost;
   * - at most the rows that were live when the resize came show twice (the
   *   top of a live row the terminal rewrapped).
   */
  const committed = ['history 1', 'history 2', `committed ${'x'.repeat(48)}`, 'committed short'];
  const liveRow = `live ${'y'.repeat(50)}`;

  for (const [mode, reflow, cursorLine] of [
    ['rewrapping (as xterm.js)', true, false],
    ['rewrapping the cursor\'s line too (as VTE, iTerm2)', true, true],
    ['not rewrapping', false, false],
  ] as const) {
    for (const inFlight of [false, true]) {
      it(`${mode}${inFlight ? ', with an update on its way' : ''}: committed lines stay, nothing is lost, at most the live rows show twice`, async () => {
        const term = emulate(60, 16, { reflow, cursorLine });
        const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
        region.start({ row: 1, col: 1 });
        region.update(rows(...committed), rows(liveRow, 'status'));
        await term.flush();
        const liveAtResize = 2;

        term.terminal.resize(30, 16);
        // Written for 60 columns, drawn at 30: it commits the live row and shows the next.
        const late = inFlight ? [liveRow] : [];
        if (inFlight) {
          region.update(rows(liveRow), rows(`next ${'z'.repeat(40)}`, 'status'));
        }
        region.relayout();
        region.update([], rows('next', 'status'));
        region.update(rows('next', 'done'), []);
        region.finish();

        await term.flush();
        const lines = logicalLines(term.terminal);
        // A terminal that does not rewrap cuts the rows that were on screen at the new width.
        const expected = [...committed.map((line) => (reflow ? line : line.slice(0, 30))), ...late, 'next', 'done'];
        // Every committed line, whole and in order (the terminal may have rewrapped them; joined back, they are as written).
        let from = 0;
        for (const line of expected) {
          const at = lines.indexOf(line, from);
          assert.ok(at >= 0, `${JSON.stringify(line)} lost or changed:\n${lines.join('\n')}`);
          from = at + 1;
        }
        const extra = lines.filter((line) => !expected.includes(line));
        assert.ok(extra.length <= liveAtResize, `more than the live rows show twice:\n${lines.join('\n')}`);
        for (const line of extra) {
          assert.ok(liveRow.startsWith(line) || `next ${'z'.repeat(40)}`.startsWith(line) || 'status'.startsWith(line),
            `${JSON.stringify(line)} is not part of a row that was live:\n${lines.join('\n')}`);
        }
        if (!reflow) {
          assert.deepEqual(extra, [], 'a terminal that does not rewrap leaves nothing behind');
        }
      });
    }
  }

  it('when the terminal rewraps live rows into more rows than were printed, keeps committed rows and leaves at most those rows\' text behind', async () => {
    const term = emulate(90, 20);
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 1, col: 1 });
    const committedRows = ['committed one', `committed ${'c'.repeat(70)}`];
    // Three live rows of 85 cells above the cursor: at 30 columns each takes 3 rows, 9 in all for 3 printed.
    const live = ['a', 'b', 'd'].map((letter) => `${letter} ${letter.repeat(83)}`);
    region.update(rows(...committedRows), rows(...live, 'status'));
    await term.flush();
    term.terminal.resize(30, 20);
    region.relayout();
    region.update([], rows('repainted', 'status'));
    region.update(rows('repainted'), []);
    region.finish();
    await term.flush();
    const lines = logicalLines(term.terminal);
    assert.deepEqual(lines.slice(0, 2), committedRows, lines.join('\n'));
    assert.equal(lines.at(-1), 'repainted');
    const leftover = lines.slice(2, -1);
    // What stayed behind is the top of the rewrapped live rows: their text, no more of it than there was.
    for (const line of leftover) {
      assert.ok(live.some((row) => row.startsWith(line)), `${JSON.stringify(line)} was not live:\n${lines.join('\n')}`);
    }
    assert.ok(leftover.join('').length <= live.join('').length, lines.join('\n'));
  });

  it('counts wide characters by cell, and leaves committed text alone', async () => {
    const term = emulate(50, 12);
    term.screen.write('above\r\n');
    const region = new LiveRegion(term.screen, 'truecolor', { marginRows: 1 });
    region.start({ row: 2, col: 1 });
    region.update(rows('kept'), [row('漢'.repeat(22)), row('status')]);
    await term.flush();
    term.terminal.resize(15, 12);
    region.relayout();
    region.update([], rows('relaid'));
    await term.flush();
    const lines = logicalLines(term.terminal);
    assert.deepEqual(lines.slice(0, 2), ['above', 'kept'], lines.join('\n'));
    assert.equal(lines.at(-1), 'relaid');
  });
});

describe('rowsNeeded', () => {
  it('counts the rows a terminal wraps text into, by cell', () => {
    assert.equal(rowsNeeded('', 10), 1);
    assert.equal(rowsNeeded('abcdefghij', 10), 1);
    assert.equal(rowsNeeded('abcdefghijk', 10), 2);
    // Five wide characters fit in 10 cells; at 9 the fifth moves whole to the next row.
    assert.equal(rowsNeeded('漢字漢字漢', 10), 1);
    assert.equal(rowsNeeded('漢字漢字漢', 9), 2);
    assert.equal(rowsNeeded('a漢字漢字', 9), 1);
    assert.equal(rowsNeeded('e\u0301'.repeat(10), 10), 1);
  });
});
