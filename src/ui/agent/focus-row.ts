import type { PaintSpan } from '../../render/inline-painter.js';
import type { PaintRow } from '../../render/live-region.js';
import { DEFAULT_COLOR, type CellColor, type ColorDepth } from '../../render/sgr.js';

/*
 * The row the keyboard focus is on, marked where it is painted: `▌` in the
 * accent in column 1, on a subtle selection background. The mark is never
 * part of a row's layout, so a row that goes to scrollback never carries it
 * and moving the focus lays nothing out again.
 */

export const FOCUS_MARK = '▌';

/** The selection background: a soft tint, so dropped below 256 colours (bold stands in there). */
const SELECTION: Readonly<Record<'truecolor' | 'ansi256', CellColor>> = {
  truecolor: { kind: 'rgb', r: 0x1b, g: 0x1e, b: 0x26 },
  ansi256: { kind: 'indexed', index: 234 },
};
const ACCENT: CellColor = { kind: 'indexed', index: 5 };
const BOLD = 1;

/** Each character of the span is one cell: it can be cut anywhere. */
const narrow = (span: PaintSpan): boolean => Array.from(span.text).length === span.width;

const withText = (span: PaintSpan, text: string): PaintSpan => ({ ...span, text, width: span.width - (span.text.length - text.length) });

/**
 * `row` one cell shorter, for the mark: a blank first cell goes (an
 * indented row keeps its place), else a blank last cell, else a space from
 * the widest gap between words (a row with a time at its right edge keeps
 * it), else the last cell.
 */
const makeRoom = (row: PaintRow): PaintSpan[] => {
  const spans = [...row];
  const first = spans[0];
  if (first && narrow(first) && first.text.startsWith(' ') && first.style.bg.kind === 'default') {
    spans[0] = withText(first, first.text.slice(1));
    return spans;
  }
  const last = spans.at(-1);
  if (last && narrow(last) && last.text.endsWith(' ')) {
    spans[spans.length - 1] = withText(last, last.text.slice(0, -1));
    return spans;
  }
  let widest: { index: number; at: number; length: number } | undefined;
  spans.forEach((span, index) => {
    if (!narrow(span)) {
      return;
    }
    for (const match of span.text.matchAll(/ {2,}/g)) {
      if (!widest || match[0].length > widest.length) {
        widest = { index, at: match.index, length: match[0].length };
      }
    }
  });
  if (widest) {
    const span = spans[widest.index]!;
    spans[widest.index] = withText(span, span.text.slice(0, widest.at) + span.text.slice(widest.at + 1));
    return spans;
  }
  if (last) {
    const characters = Array.from(last.text);
    characters.pop();
    const text = characters.join('');
    // A wide last character leaves a cell to fill.
    spans[spans.length - 1] = narrow(last) ? withText(last, text) : { ...last, text: `${text} `, width: last.width - 1 };
  }
  return spans;
};

/** `row` as the focused row: the mark in column 1, the rest a cell to the right where it must, all on the selection. */
export const markFocusedRow = (row: PaintRow, depth: ColorDepth): PaintRow => {
  const selection = depth === 'truecolor' || depth === 'ansi256' ? SELECTION[depth] : undefined;
  const restyle = (span: PaintSpan): PaintSpan => ({
    ...span,
    style: { ...span.style, bg: selection ?? span.style.bg, attributes: span.style.attributes | (selection ? 0 : BOLD) },
  });
  const mark: PaintSpan = { text: FOCUS_MARK, width: 1, style: { fg: ACCENT, bg: DEFAULT_COLOR, attributes: 0 } };
  return [mark, ...makeRoom(row)].filter((span) => span.width > 0).map(restyle);
};
