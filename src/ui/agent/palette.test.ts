import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeRow } from '../../render/inline-painter.js';
import type { Segment } from './lines.js';
import { DIFF, resolveColors, rgb, SYNTAX } from './palette.js';
import { lineToPaintRow } from './paint-line.js';
import { toStyledText } from './styled.js';

const keyword: Segment = { text: 'const', tone: 'accent', fg: SYNTAX.keyword.fg };
const tinted: Segment = { text: 'x', fg: DIFF.text, bg: DIFF.addRow };
const hard: Segment = { text: 'y', bg: rgb('#ff0000') };

describe('segment colours', () => {
  it('parses hex colours, soft or not', () => {
    assert.deepEqual(rgb('#0f2a19'), { r: 15, g: 42, b: 25 });
    assert.deepEqual(rgb('0f2a19', { soft: true }), { r: 15, g: 42, b: 25, soft: true });
  });

  it('keeps explicit colours in truecolor, and when the depth is not known', () => {
    for (const depth of ['truecolor', undefined] as const) {
      assert.deepEqual(resolveColors(tinted, depth), { fg: DIFF.text, bg: DIFF.addRow });
    }
  });

  it('uses the palette entry a tint names at 256 colours, the colour itself otherwise', () => {
    assert.deepEqual(resolveColors(tinted, 'ansi256'), { fg: DIFF.text, bg: 22 });
    assert.equal(encodeRow(lineToPaintRow([{ text: 'x', bg: DIFF.removeWord }], 'ansi256'), 'ansi256'), '\u001b[0;48;5;88mx');
  });

  it('drops soft tints and foregrounds on 16-colour terminals, keeping a hard background', () => {
    assert.deepEqual(resolveColors(tinted, 'ansi16'), { fg: undefined, bg: undefined });
    assert.deepEqual(resolveColors(hard, 'ansi16'), { fg: undefined, bg: hard.bg });
  });

  it('keeps nothing without colour', () => {
    assert.deepEqual(resolveColors(tinted, 'none'), { fg: undefined, bg: undefined });
    assert.deepEqual(resolveColors(hard, 'none'), { fg: undefined, bg: undefined });
  });

  it('paints a keyword in its colour, or its tone below 256 colours', () => {
    const paint = (depth: 'truecolor' | 'ansi256' | 'ansi16' | 'none'): string => encodeRow(lineToPaintRow([keyword], depth), depth);
    assert.equal(paint('truecolor'), '\u001b[0;38;2;198;120;221mconst');
    assert.equal(paint('ansi256'), '\u001b[0;38;5;176mconst');
    assert.equal(paint('ansi16'), '\u001b[0;35mconst');
    assert.equal(paint('none'), '\u001b[0mconst');
  });

  it('gives OpenTUI text the same colours', () => {
    const [deep] = toStyledText([[keyword, tinted]], 'truecolor').chunks.slice(0, 1);
    assert.equal(deep!.fg?.intent, 'rgb');
    const chunks = toStyledText([[keyword, tinted]], 'ansi16').chunks;
    assert.equal(chunks[0]!.fg?.intent, 'indexed', 'the tone stands in');
    assert.equal(chunks[1]!.bg, undefined, 'no tint');
    assert.equal(toStyledText([[tinted]], 'truecolor').chunks[0]!.bg?.intent, 'rgb');
    assert.equal(toStyledText([[tinted]], 'ansi256').chunks[0]!.bg?.slot, 22);
  });
});
