import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PaintRow } from '../../render/live-region.js';
import { encodeRow } from '../../render/inline-painter.js';
import { FOCUS_MARK, markFocusedRow } from './focus-row.js';
import { seg } from './lines.js';
import { lineToPaintRow } from './paint-line.js';

const text = (row: PaintRow): string => row.map((span) => span.text).join('');
const width = (row: PaintRow): number => row.reduce((sum, span) => sum + span.width, 0);

describe('markFocusedRow', () => {
  it('puts the mark in column 1 and keeps an indented row in place', () => {
    const row = lineToPaintRow([seg('   ✓  $ Ran      ls'), seg(' '.repeat(10))]);
    const marked = markFocusedRow(row, 'truecolor');
    assert.equal(text(marked), `${FOCUS_MARK}  ✓  $ Ran      ls${' '.repeat(10)}`);
    assert.equal(width(marked), width(row));
  });

  it('keeps the right edge of a row that fills the width, taking a cell from the gap', () => {
    const row = lineToPaintRow([seg('▸ 4 steps  ran ls'), seg('      '), seg('+24 −2   0.9s')]);
    const marked = markFocusedRow(row, 'ansi256');
    assert.equal(text(marked), `${FOCUS_MARK}▸ 4 steps  ran ls     +24 −2   0.9s`);
    assert.equal(width(marked), width(row));
  });

  it('takes a blank last cell when there is one', () => {
    const row = lineToPaintRow([seg('✻ Thought for 2s · Planning  ')]);
    assert.equal(text(markFocusedRow(row, 'truecolor')), `${FOCUS_MARK}✻ Thought for 2s · Planning `);
  });

  it('cuts the last cell of a row with no blank to give', () => {
    const row = lineToPaintRow([seg('▸abcdef')]);
    assert.equal(text(markFocusedRow(row, 'truecolor')), `${FOCUS_MARK}▸abcde`);
  });

  it('draws the mark in the accent on the selection background at 256 colours and above', () => {
    const row = lineToPaintRow([seg('▸ 2 steps ')]);
    const truecolor = markFocusedRow(row, 'truecolor');
    assert.deepEqual(truecolor[0]!.style.fg, { kind: 'indexed', index: 5 });
    assert.ok(truecolor.every((span) => span.style.bg.kind === 'rgb' && span.style.bg.r === 0x1b));
    const ansi256 = markFocusedRow(row, 'ansi256');
    assert.ok(ansi256.every((span) => span.style.bg.kind === 'indexed' && span.style.bg.index === 234));
  });

  it('drops the tint below 256 colours and makes the row bold instead', () => {
    for (const depth of ['ansi16', 'none'] as const) {
      const marked = markFocusedRow(lineToPaintRow([seg('▸ 2 steps ')]), depth);
      assert.ok(marked.every((span) => span.style.bg.kind === 'default' && (span.style.attributes & 1) === 1), depth);
      assert.ok(encodeRow(marked, depth).includes(FOCUS_MARK));
    }
  });
});
