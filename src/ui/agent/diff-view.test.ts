import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeRow } from '../../render/inline-painter.js';
import { diffLines } from './diff.js';
import {
  changedSpans,
  foldRow,
  pairLines,
  parseDiffLayout,
  renderDiff,
  renderNewFile,
  resolveDiffLayout,
  type DiffViewOptions,
} from './diff-view.js';
import { lineText, lineWidth, type Line, type Segment } from './lines.js';
import { DIFF, SYNTAX } from './palette.js';
import { lineToPaintRow } from './paint-line.js';

const options = (partial: Partial<DiffViewOptions> = {}): DiffViewOptions =>
  ({ width: 80, layout: 'unified', language: 'ts', maxRows: 12, ...partial });

const texts = (rows: readonly Line[]): string[] => rows.map((row) => lineText(row).trimEnd());

/** The text of a row drawn on `bg`, joined. */
const textOn = (row: Line, bg: unknown): string => row.filter((segment) => segment.bg === bg).map((segment) => segment.text).join('');

const segmentAt = (row: Line, text: string): Segment | undefined => row.find((segment) => segment.text.includes(text));

describe('changed spans', () => {
  it('sets the common start and end aside, widened to whole words', () => {
    const before = '<a href="#bits">Bits</a>';
    const after = '<a href="#bits">1 · Bits and bytes</a>';
    const spans = changedSpans(before, after)!;
    assert.equal(before.slice(...spans.before), 'Bits');
    assert.equal(after.slice(...spans.after), '1 · Bits and bytes');
  });

  it('leaves the space around a change untinted', () => {
    const after = "name: 'Ada Lovelace' }";
    const spans = changedSpans("name: 'Ada' }", after)!;
    assert.equal(after.slice(...spans.after), 'Lovelace');
  });

  it('marks a word changed inside it as a whole', () => {
    const spans = changedSpans('const total = count;', 'const total = counter;')!;
    assert.equal('const total = counter;'.slice(...spans.after), 'counter');
    assert.equal('const total = count;'.slice(...spans.before), 'count');
  });

  it('gives nothing when the lines share nothing but space', () => {
    assert.equal(changedSpans('  if (!user) {', '  return x;'), undefined);
  });

  it('counts in UTF-16 offsets without splitting a character', () => {
    const before = 'label("🙂 ok")';
    const after = 'label("🙂 fine")';
    const spans = changedSpans(before, after)!;
    assert.equal(after.slice(...spans.after), 'fine');
  });
});

describe('pairing removed and added lines', () => {
  it('pairs each removed line with the added line it became, in order', () => {
    const pairs = pairLines(
      ['  return <Card user={user} />;'],
      ['  if (!user) {', '    return <NotFound />;', '  }', '  return <Card user={user} compact />;'],
    );
    assert.deepEqual(pairs.map(({ removed, added }) => [removed, added]), [[0, 3]]);
  });

  it('leaves lines that are not alike unpaired', () => {
    assert.deepEqual(pairLines(['alpha beta gamma'], ['completely different']), []);
  });
});

describe('unified layout', () => {
  const lines = diffLines('a\nconst x = 1;\nc\n', 'a\nconst x = 2;\nnew\nc\n', { old: 9, new: 9 });

  it('numbers rows (old on removed, new on added and unchanged) with signs', () => {
    const { rows, hiddenChanges } = renderDiff(lines, options());
    assert.deepEqual(texts(rows), [
      '   9   a',
      '  10 - const x = 1;',
      '  10 + const x = 2;',
      '  11 + new',
      '  12   c',
    ]);
    assert.equal(hiddenChanges, 0);
  });

  it('tints changed rows across the full width and the changed word more strongly', () => {
    const { rows } = renderDiff(lines, options({ width: 40 }));
    const [, removed, added, alone] = rows;
    for (const row of [removed!, added!, alone!]) {
      assert.equal(lineWidth(row), 40, 'a changed row is as wide as the view');
    }
    assert.equal(rows[0]!.some((segment) => segment.bg), false, 'unchanged rows have no tint');
    assert.equal(removed![0]!.bg, undefined, 'the indent is never tinted');
    assert.equal(textOn(removed!, DIFF.removeWord), '1');
    assert.equal(textOn(added!, DIFF.addWord), '2');
    assert.equal(textOn(alone!, DIFF.addWord), '', 'an added line with no pair has no word emphasis');
    assert.match(textOn(alone!, DIFF.addRow), /new\s+$/);
  });

  it('gives code on a tint a light colour of its own and keeps syntax colours', () => {
    const { rows } = renderDiff(lines, options());
    assert.equal(segmentAt(rows[1]!, 'const')?.fg, SYNTAX.keyword.fg);
    assert.equal(segmentAt(rows[1]!, ' x ')?.fg, DIFF.text);
    assert.equal(segmentAt(rows[0]!, 'a')?.fg, undefined, 'plain code on an unchanged row keeps the terminal colour');
  });

  it('shows a gap row between hunks and folds after maxRows, counting the changed lines left out', () => {
    const before = Array.from({ length: 40 }, (_, index) => `line ${index}`);
    const after = before.map((line, index) => (index === 3 || index === 30 || index === 31 ? `${line}!` : line));
    const all = renderDiff(diffLines(before.join('\n'), after.join('\n')), options({ maxRows: 20 }));
    assert.ok(texts(all.rows).some((row) => row.trim() === '⋯'), texts(all.rows).join('\n'));
    assert.equal(all.hiddenChanges, 0);
    const cut = renderDiff(diffLines(before.join('\n'), after.join('\n')), options({ maxRows: 7 }));
    assert.ok(cut.rows.length <= 7);
    assert.equal(cut.hiddenChanges, 4, 'the second hunk did not fit');
    assert.notEqual(lineText(cut.rows.at(-1)!).trim(), '⋯', 'no gap row at the end');
    assert.equal(lineText(foldRow(cut.hiddenChanges)), '  … 4 more lines');
    assert.equal(lineText(foldRow(1)), '  … 1 more line');
  });

  it('cuts long lines with an ellipsis, tint and all', () => {
    const { rows } = renderDiff(diffLines('short\n', `${'x'.repeat(200)}\n`), options({ width: 50 }));
    const added = rows[1]!;
    assert.equal(lineWidth(added), 50);
    assert.ok(lineText(added).endsWith('…'));
    assert.equal(added.at(-1)!.bg, DIFF.addRow);
  });
});

describe('split layout', () => {
  const lines = diffLines(
    '<nav class="toc">\n  <a href="#bits">Bits</a>\n  <a href="#gates">Gates</a>\n</nav>\n',
    '<nav class="toc">\n  <a href="#bits">1 · Bits and bytes</a>\n  <a href="#gates">2 · Logic gates</a>\n  <a href="#adder">3 · Adding</a>\n</nav>\n',
    { old: 12, new: 12 },
  );

  it('puts old on the left and new on the right, pairs side by side, filler under the shorter side', () => {
    const { rows } = renderDiff(lines, options({ width: 100, layout: 'split', language: 'html' }));
    assert.equal(rows.length, 5);
    const sides = rows.map((row) => lineText(row).split('│').map((side) => side.trimEnd()));
    assert.deepEqual(sides, [
      ['   12   <nav class="toc">', ' 12   <nav class="toc">'],
      ['   13 -   <a href="#bits">Bits</a>', ' 13 +   <a href="#bits">1 · Bits and bytes</a>'],
      ['   14 -   <a href="#gates">Gates</a>', ' 14 +   <a href="#gates">2 · Logic gates</a>'],
      ['', ' 15 +   <a href="#adder">3 · Adding</a>'],
      ['   15   </nav>', ' 16   </nav>'],
    ]);
    assert.equal(textOn(rows[1]!, DIFF.removeWord), 'Bits');
    assert.equal(textOn(rows[1]!, DIFF.addWord), '1 · Bits and bytes');
    assert.match(textOn(rows[3]!, DIFF.filler), /^ +$/, 'the empty side is filler');
  });

  it('keeps every row to the width, both panes equal, at several widths', () => {
    for (const width of [24, 61, 100, 123, 150, 201]) {
      const { rows } = renderDiff(lines, options({ width, layout: 'split', language: 'html' }));
      for (const row of rows) {
        assert.ok(lineWidth(row) <= width, `${width}: ${lineText(row)}`);
        const text = lineText(row);
        const left = text.indexOf('│');
        assert.ok(Math.abs(left - 2 - (width - 3 - (left - 2))) <= 1, `${width}: panes are even`);
      }
      for (const row of rows.slice(1, 4)) {
        assert.equal(lineWidth(row), width, `${width}: a changed row fills the width`);
      }
    }
  });

  it('handles wide characters without overflowing a pane', () => {
    const wide = diffLines('title = "日本語のタイトル"\n', 'title = "日本語のタイトルです、とても長い説明文がここに続きます"\n');
    for (const layout of ['split', 'unified'] as const) {
      for (const width of [30, 41, 80]) {
        for (const row of renderDiff(wide, options({ width, layout })).rows) {
          assert.ok(lineWidth(row) <= width, `${layout} ${width}: ${lineText(row)} is ${lineWidth(row)}`);
        }
      }
    }
  });

  it('picks split in auto only when each pane gets 60 cells', () => {
    assert.equal(resolveDiffLayout('auto', 100), 'unified');
    assert.equal(resolveDiffLayout('auto', 122), 'unified');
    assert.equal(resolveDiffLayout('auto', 123), 'split');
    assert.equal(resolveDiffLayout('unified', 200), 'unified');
    assert.equal(resolveDiffLayout('split', 40), 'split');
    assert.equal(parseDiffLayout('split'), 'split');
    assert.equal(parseDiffLayout('sideways'), 'auto');
    assert.equal(parseDiffLayout(undefined), 'auto');
  });
});

describe('new file preview', () => {
  it('numbers and highlights the first lines, with how many are left', () => {
    const text = Array.from({ length: 15 }, (_, index) => `const v${index} = ${index};`).join('\n');
    const preview = renderNewFile(`${text}\n`, { width: 60, language: 'ts', maxRows: 12 });
    assert.equal(preview.rows.length, 12);
    assert.equal(preview.hiddenLines, 3);
    assert.equal(lineText(preview.rows[0]!).trimEnd(), '   1   const v0 = 0;');
    assert.notEqual(segmentAt(preview.rows[0]!, 'const')?.fg, undefined);
    assert.equal(renderNewFile('', { width: 60, language: 'ts', maxRows: 12 }).rows.length, 0);
  });
});

describe('diff colours at each depth', () => {
  const { rows } = renderDiff(diffLines('let a = 1;\n', 'let a = 2;\n'), options({ width: 30 }));
  const encoded = (depth: Parameters<typeof encodeRow>[1]): string => rows.map((row) => encodeRow(lineToPaintRow(row, depth), depth)).join('\n');

  it('paints tints and syntax colours in truecolor and 256 colours', () => {
    assert.match(encoded('truecolor'), /48;2;53;18;26/, 'the removed row tint');
    assert.match(encoded('truecolor'), /48;2;92;29;40/, 'the removed word tint');
    assert.match(encoded('truecolor'), /38;2;198;120;221/, 'the keyword colour');
    assert.match(encoded('ansi256'), /48;5;\d+/);
  });

  it('drops tints on 16-colour terminals and uses the palette tones for code', () => {
    const text = encoded('ansi16');
    assert.doesNotMatch(text, /\[[0-9;]*;(?:4[0-7]|10[0-7])m/, 'no background at all');
    assert.doesNotMatch(text, /;(?:38|48);[25];/, 'no 256 or RGB colours');
    assert.match(text, /;35m/, 'the keyword in the accent tone');
    assert.match(text, /;31m/, 'the minus sign in the error tone');
  });

  it('writes no colour at all without colour, signs still there', () => {
    const text = encoded('none');
    assert.doesNotMatch(text, /\[[0-9;]*;(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;|m)/);
    const plain = text.replace(/\u001b\[[0-9;]*m/g, '');
    assert.match(plain, / - let a = 1;/);
    assert.match(plain, / \+ let a = 2;/);
  });
});

describe('a large rewrite', () => {
  // 500 lines each changed into another: a rewrite, the size diff.ts still compares line by line.
  const before = Array.from({ length: 500 }, (_, index) => `  const value${index} = compute(${index}, 'before');`).join('\n');
  const after = Array.from({ length: 500 }, (_, index) => `  const value${index} = compute(${index}, 'after', true);`).join('\n');
  const lines = diffLines(before, after);

  it('pairs nothing past a few hundred comparisons', () => {
    const removed = lines.filter((line) => line.kind === 'remove').map((line) => line.text);
    const added = lines.filter((line) => line.kind === 'add').map((line) => line.text);
    assert.equal(removed.length * added.length, 250_000);
    assert.deepEqual(pairLines(removed, added), []);
  });

  for (const layout of ['unified', 'split'] as const) {
    it(`draws only the rows it shows, quickly, in the ${layout} layout`, () => {
      const started = performance.now();
      const result = renderDiff(lines, { width: 160, layout, language: 'ts', maxRows: 12 });
      const elapsed = performance.now() - started;
      assert.equal(result.rows.length, 12);
      assert.equal(result.hiddenChanges, 1000 - (layout === 'split' ? 24 : 12));
      // Comparing every pair took seconds; drawing twelve rows takes a few milliseconds.
      assert.ok(elapsed < 250, `took ${elapsed.toFixed(1)} ms`);
    });
  }

  it('draws the same rows again from a cache, as a spinner tick asks for them', () => {
    const options = { width: 120, layout: 'unified' as const, language: 'ts', maxRows: 12 };
    const first = renderDiff(lines, options);
    assert.equal(renderDiff(lines, options), first);
    assert.notEqual(renderDiff(lines, { ...options, width: 100 }), first, 'another width draws again');
  });
});
