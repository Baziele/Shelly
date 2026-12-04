import { highlightCodeLine } from './code-highlight.js';
import { diffHunks, type DiffLine } from './diff.js';
import { padLine, sanitizeText, seg, type Line, type Rgb, type Segment } from './lines.js';
import { DIFF } from './palette.js';

/*
 * Edits and new files as rows of highlighted code with line numbers: a
 * unified layout (old and new lines one under the other) or a split one (old
 * on the left, new on the right). Changed rows get a soft tint across the
 * row, and within a changed line paired with its replacement, the part that
 * changed gets a stronger one. Without colour (or on 16-colour terminals,
 * where tints are dropped) the `-` and `+` signs still say what changed.
 */

export type DiffLayout = 'unified' | 'split';
/** As configured: `auto` picks split when the terminal is wide enough. */
export type DiffLayoutSetting = 'auto' | DiffLayout;

export const DIFF_LAYOUT_SETTINGS: readonly DiffLayoutSetting[] = ['auto', 'unified', 'split'];

/** A configured value as a layout setting: anything unknown is `auto`. */
export const parseDiffLayout = (value: unknown): DiffLayoutSetting =>
  DIFF_LAYOUT_SETTINGS.find((setting) => setting === value) ?? 'auto';

/** Cells each pane of a split diff needs at least, for `auto` to pick split. */
export const MIN_SPLIT_PANE = 60;
const SEPARATOR = '│';

/** The layout `setting` means at `width` cells (including the indent). */
export const resolveDiffLayout = (setting: DiffLayoutSetting, width: number, indent = DEFAULT_INDENT): DiffLayout => {
  if (setting !== 'auto') {
    return setting;
  }
  return Math.floor((width - indent - SEPARATOR.length) / 2) >= MIN_SPLIT_PANE ? 'split' : 'unified';
};

export interface DiffViewOptions {
  /** Cells across, indent included. */
  readonly width: number;
  readonly layout: DiffLayoutSetting;
  /** For highlighting: `languageForPath` of the file. */
  readonly language: string;
  /** Rows at most, before the fold; changes past them are counted, not shown. */
  readonly maxRows: number;
  /** Cells left blank (and untinted) before every row. */
  readonly indent?: number;
  /** Unchanged lines shown around each run of changes. */
  readonly context?: number;
}

export interface DiffRender {
  readonly rows: Line[];
  /** Changed lines (added or removed) not shown. */
  readonly hiddenChanges: number;
}

const DEFAULT_INDENT = 2;
const DEFAULT_CONTEXT = 2;

/** A code line for one row: control characters gone, tabs expanded, trailing space trimmed. */
const oneLineCode = (text: string): string => sanitizeText(text).replace(/\n/g, ' ').trimEnd();

// ─── Pairing and the changed span ──────────────────────────────────────────

/** UTF-16 offsets into a line: [start, end). */
type Span = readonly [start: number, end: number];

const isWordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_$]/u.test(char);

/**
 * The parts of `before` and `after` that differ, once their common start and
 * end are set aside, widened to whole words. Undefined when nothing in common
 * is left: the whole line changed, and marking all of it says nothing.
 */
export const changedSpans = (before: string, after: string): { readonly before: Span; readonly after: Span } | undefined => {
  const a = Array.from(before);
  const b = Array.from(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  // Whole words: a change inside a word marks the word.
  while (prefix > 0 && isWordChar(a[prefix - 1]) && (isWordChar(a[prefix]) || isWordChar(b[prefix]))) {
    prefix--;
  }
  while (suffix > 0 && isWordChar(a[a.length - suffix]) && (isWordChar(a[a.length - suffix - 1]) || isWordChar(b[b.length - suffix - 1]))) {
    suffix--;
  }
  const common = a.slice(0, prefix).join('').trim().length + a.slice(a.length - suffix).join('').trim().length;
  if (common === 0) {
    return undefined;
  }
  const offset = (chars: string[], count: number): number => chars.slice(0, count).join('').length;
  /** The span without space at its ends: a tint on a space reads as a stray block. */
  const trimmed = (text: string, start: number, end: number): Span => {
    const inner = text.slice(start, end);
    const lead = inner.length - inner.trimStart().length;
    const trail = inner.trimStart().length - inner.trim().length;
    return inner.trim() === '' ? [start, end] : [start + lead, end - trail];
  };
  return {
    before: trimmed(before, offset(a, prefix), offset(a, a.length - suffix)),
    after: trimmed(after, offset(b, prefix), offset(b, b.length - suffix)),
  };
};

interface Pair {
  readonly removed: number;
  readonly added: number;
  readonly spans: NonNullable<ReturnType<typeof changedSpans>>;
}

/** Share of two lines' text (leading and trailing space aside) outside their changed spans. */
const likeness = (before: string, after: string, spans: NonNullable<ReturnType<typeof changedSpans>>): number => {
  const common = before.length - (spans.before[1] - spans.before[0]);
  const longest = Math.max(before.trim().length, after.trim().length, 1);
  return (common - (before.length - before.trimStart().length)) / longest;
};

/** Below this likeness two lines are not an edit of one another, and neither is marked. */
const MIN_LIKENESS = 0.4;

/**
 * Removed lines paired with the added lines they were edited into, in order:
 * each removed line with the most alike added line after the last pair.
 */
export const pairLines = (removed: readonly string[], added: readonly string[]): Pair[] => {
  const pairs: Pair[] = [];
  let from = 0;
  removed.forEach((before, at) => {
    let best: Pair | undefined;
    let bestScore = MIN_LIKENESS;
    for (let candidate = from; candidate < added.length; candidate++) {
      const spans = changedSpans(before, added[candidate]!);
      const score = spans ? likeness(before, added[candidate]!, spans) : 0;
      if (spans && score >= bestScore && (!best || score > bestScore)) {
        best = { removed: at, added: candidate, spans };
        bestScore = score;
      }
    }
    if (best) {
      pairs.push(best);
      from = best.added + 1;
    }
  });
  return pairs;
};

/** `line` with `bg` on the text in `span` (UTF-16 offsets), segments split where it starts and ends. */
const emphasize = (line: Line, span: Span, bg: Rgb): Line => {
  const [from, to] = span;
  if (from >= to) {
    return line;
  }
  const result: Segment[] = [];
  let at = 0;
  for (const segment of line) {
    const start = at;
    const end = at + segment.text.length;
    at = end;
    if (end <= from || start >= to) {
      result.push(segment);
      continue;
    }
    const cutFrom = Math.max(from, start) - start;
    const cutTo = Math.min(to, end) - start;
    if (cutFrom > 0) {
      result.push({ ...segment, text: segment.text.slice(0, cutFrom) });
    }
    result.push({ ...segment, text: segment.text.slice(cutFrom, cutTo), bg });
    if (cutTo < segment.text.length) {
      result.push({ ...segment, text: segment.text.slice(cutTo) });
    }
  }
  return result;
};

/** Every segment on `bg`, unless it has its own; text with no colour of its own is set light, to read on the tint. */
const onTint = (line: Line, bg: Rgb | undefined): Line => bg === undefined
  ? line
  : line.map((segment) => ({ ...segment, bg: segment.bg ?? bg, fg: segment.fg ?? DIFF.text }));

// ─── Rows ───────────────────────────────────────────────────────────────────

type Side = 'remove' | 'add' | 'context';

/** One side of a row: a line (with its changed span, when paired) or nothing. */
interface Cell {
  readonly side: Side;
  readonly number: number | undefined;
  readonly code: string;
  readonly span?: Span;
}

type Row =
  | { readonly type: 'unified'; readonly cell: Cell }
  | { readonly type: 'split'; readonly left: Cell | undefined; readonly right: Cell | undefined }
  | { readonly type: 'gap' };

const changedIn = (row: Row): number => {
  switch (row.type) {
    case 'unified':
      return row.cell.side === 'context' ? 0 : 1;
    case 'split':
      return row.left?.side === 'context' ? 0 : (row.left ? 1 : 0) + (row.right ? 1 : 0);
    case 'gap':
      return 0;
  }
};

const cellOf = (line: DiffLine, span?: Span): Cell => ({
  side: line.kind,
  number: line.kind === 'remove' ? line.oldLine : line.newLine,
  code: oneLineCode(line.text),
  ...(span ? { span } : {}),
});

/** The rows of `lines[start..end)`: runs of changes paired up, removed lines first. */
const hunkRows = (lines: readonly DiffLine[], start: number, end: number, layout: DiffLayout): Row[] => {
  const rows: Row[] = [];
  let index = start;
  while (index < end) {
    const line = lines[index]!;
    if (line.kind === 'context') {
      rows.push(layout === 'unified'
        ? { type: 'unified', cell: cellOf(line) }
        : { type: 'split', left: { ...cellOf(line), number: line.oldLine }, right: cellOf(line) });
      index++;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < end && lines[index]!.kind !== 'context') {
      (lines[index]!.kind === 'remove' ? removed : added).push(lines[index]!);
      index++;
    }
    const removedCode = removed.map((line) => oneLineCode(line.text));
    const addedCode = added.map((line) => oneLineCode(line.text));
    const pairs = pairLines(removedCode, addedCode);
    const removedCells = removed.map((line, at) => {
      const pair = pairs.find((candidate) => candidate.removed === at);
      return cellOf(line, pair?.spans.before);
    });
    const addedCells = added.map((line, at) => {
      const pair = pairs.find((candidate) => candidate.added === at);
      return cellOf(line, pair?.spans.after);
    });
    if (layout === 'unified') {
      rows.push(...[...removedCells, ...addedCells].map((cell): Row => ({ type: 'unified', cell })));
      continue;
    }
    // Side by side: each pair on one row; between pairs, what is left on each side shares rows.
    let nextRemoved = 0;
    let nextAdded = 0;
    for (const anchor of [...pairs, { removed: removedCells.length, added: addedCells.length, spans: undefined }]) {
      const lefts = removedCells.slice(nextRemoved, anchor.removed);
      const rights = addedCells.slice(nextAdded, anchor.added);
      for (let at = 0; at < Math.max(lefts.length, rights.length); at++) {
        rows.push({ type: 'split', left: lefts[at], right: rights[at] });
      }
      if (anchor.spans) {
        rows.push({ type: 'split', left: removedCells[anchor.removed], right: addedCells[anchor.added] });
      }
      nextRemoved = anchor.removed + 1;
      nextAdded = anchor.added + 1;
    }
  }
  return rows;
};

interface Look {
  readonly row: Rgb | undefined;
  readonly word: Rgb | undefined;
  readonly sign: string;
  readonly signSegment: (text: string) => Segment;
  readonly numberSegment: (text: string) => Segment;
}

const gutterSegment = (text: string): Segment => ({ text, tone: 'muted', fg: DIFF.gutter });

const LOOKS: Record<Side, Look> = {
  context: { row: undefined, word: undefined, sign: ' ', signSegment: (text) => seg(text), numberSegment: gutterSegment },
  remove: {
    row: DIFF.removeRow,
    word: DIFF.removeWord,
    sign: '-',
    signSegment: (text) => ({ text, tone: 'error', fg: DIFF.removeSign, bold: true }),
    numberSegment: (text) => ({ text, tone: 'error', fg: DIFF.removeSign }),
  },
  add: {
    row: DIFF.addRow,
    word: DIFF.addWord,
    sign: '+',
    signSegment: (text) => ({ text, tone: 'success', fg: DIFF.addSign, bold: true }),
    numberSegment: (text) => ({ text, tone: 'success', fg: DIFF.addSign }),
  },
};

interface CellStyle {
  readonly gutter: number;
  readonly language: string;
  /** Split panes number every row in the gutter's grey; unified rows colour changed numbers like their sign. */
  readonly quietNumbers: boolean;
}

/** A cell as a line `width` cells wide: number, sign, code, tinted when changed. */
const drawCell = (cell: Cell | undefined, width: number, style: CellStyle): Line => {
  if (!cell) {
    return padLine([], width, DIFF.filler);
  }
  const look = LOOKS[cell.side];
  let code = highlightCodeLine(cell.code, style.language);
  if (cell.span && look.word) {
    code = emphasize(code, cell.span, look.word);
  }
  const number = String(cell.number ?? '').padStart(style.gutter);
  const line: Line = [
    style.quietNumbers ? gutterSegment(number) : look.numberSegment(number),
    seg(' '),
    look.signSegment(look.sign),
    seg(' '),
    ...code,
  ];
  return padLine(onTint(line, look.row), width, look.row);
};

const drawRow = (row: Row, width: number, indent: number, style: CellStyle): Line => {
  const lead = seg(' '.repeat(indent));
  const inner = Math.max(0, width - indent);
  switch (row.type) {
    case 'gap':
      return [lead, gutterSegment('⋯'.padStart(style.gutter))];
    case 'unified':
      return [lead, ...drawCell(row.cell, inner, style)];
    case 'split': {
      const left = Math.floor((inner - SEPARATOR.length) / 2);
      const right = Math.max(0, inner - SEPARATOR.length - left);
      return [
        lead,
        ...drawCell(row.left, left, style),
        { text: SEPARATOR, tone: 'muted', fg: DIFF.separator },
        ...drawCell(row.right, right, style),
      ];
    }
  }
};

const gutterWidth = (rows: readonly Row[]): number => {
  let widest = 0;
  for (const row of rows) {
    const cells = row.type === 'unified' ? [row.cell] : row.type === 'split' ? [row.left, row.right] : [];
    for (const cell of cells) {
      widest = Math.max(widest, String(cell?.number ?? '').length);
    }
  }
  return Math.max(2, widest);
};

/**
 * A diff as rows: its hunks in order, a `⋯` row between them, at most
 * `maxRows` rows; the changed lines that did not fit are counted.
 */
export const renderDiff = (lines: readonly DiffLine[], options: DiffViewOptions): DiffRender => {
  const indent = options.indent ?? DEFAULT_INDENT;
  const layout = resolveDiffLayout(options.layout, options.width, indent);
  const totalChanges = lines.filter((line) => line.kind !== 'context').length;

  let rows: Row[] = [];
  for (const hunk of diffHunks(lines, options.context ?? DEFAULT_CONTEXT)) {
    if (rows.length >= options.maxRows) {
      break;
    }
    if (rows.length > 0) {
      rows.push({ type: 'gap' });
    }
    rows.push(...hunkRows(lines, hunk.start, hunk.end, layout));
  }
  if (rows.length > options.maxRows) {
    rows = rows.slice(0, options.maxRows);
    // Unchanged lines (or a gap) at the cut lead nowhere: the fold row follows.
    while (rows.length > 0 && changedIn(rows.at(-1)!) === 0) {
      rows.pop();
    }
  }
  const shownChanges = rows.reduce((sum, row) => sum + changedIn(row), 0);
  // A split pane's numbers keep a cell clear of the separator.
  const style: CellStyle = { gutter: gutterWidth(rows) + (layout === 'split' ? 1 : 0), language: options.language, quietNumbers: layout === 'split' };
  return {
    rows: rows.map((row) => drawRow(row, options.width, indent, style)),
    hiddenChanges: totalChanges - shownChanges,
  };
};

export interface FilePreview {
  readonly rows: Line[];
  /** Lines of the file not shown. */
  readonly hiddenLines: number;
}

/** A new file's first lines, numbered and highlighted. */
export const renderNewFile = (text: string, options: Omit<DiffViewOptions, 'layout' | 'context'>): FilePreview => {
  const indent = options.indent ?? DEFAULT_INDENT;
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const count = text === '' ? 0 : lines.length;
  const shown = lines.slice(0, Math.min(count, options.maxRows));
  const style: CellStyle = { gutter: Math.max(2, String(shown.length).length), language: options.language, quietNumbers: true };
  return {
    rows: shown.map((line, index) =>
      drawRow({ type: 'unified', cell: { side: 'context', number: index + 1, code: oneLineCode(line) } }, options.width, indent, style)),
    hiddenLines: count - shown.length,
  };
};

/** The row that ends a cut diff or preview: `… 12 more lines`. */
export const foldRow = (count: number, indent = DEFAULT_INDENT): Line =>
  [seg(`${' '.repeat(indent)}… ${count} more line${count === 1 ? '' : 's'}`, 'muted')];
