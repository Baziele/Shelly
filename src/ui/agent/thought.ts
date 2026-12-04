import type { ColorDepth } from '../../render/sgr.js';
import { fitLine, oneLine, seg, wrapText, type Line, type Rgb, type Segment } from './lines.js';
import { rgb } from './palette.js';

/*
 * The agent's thinking, as rows. A finished thought is one committed row:
 * `✻ Thought for 14s · Planning the site structure`. While it streams, the
 * live region shows its latest heading, shimmering, over the last two lines
 * of what follows that heading.
 *
 * Agents send summarized thinking as markdown in which a bold line
 * (`**Planning the site structure**`) heads one or more paragraphs; one
 * thought may hold several such sections.
 */

const THOUGHT = {
  /** The `✻` of a finished thought: the accent, a shade dimmer. */
  glyph: rgb('#7d4a8c'),
  /** Separators and the older live line: fainter than muted. */
  faint: rgb('#4a4a4a'),
} as const;

/** The live headline's colours, left to right; the bright middle is the band that moves. */
export const SHIMMER: readonly Rgb[] = ['#8f6bd8', '#c678dd', '#f0a6ff', '#c678dd', '#7aa2f7'].map((hex) => rgb(hex));

/** A line that is a heading: wholly bold (`**…**`, `__…__`) or a markdown `#` heading. */
const HEADING = /^\s*(?:\*\*(.+?)\*\*|__(.+?)__|#{1,6}\s+(.+?))\s*:?\s*$/;

const headingOf = (line: string): string | undefined => {
  const match = HEADING.exec(line);
  const text = match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
  const plain = oneLine(stripMarkdown(text));
  return plain === '' ? undefined : plain;
};

/** Markdown markers dropped: bold, emphasis, inline code. */
export const stripMarkdown = (text: string): string =>
  text
    .replace(/\*\*|__|`/g, '')
    // A lone `*` or `_` next to a word opens or closes emphasis; elsewhere (`2 * 3`) it stays.
    .replace(/(^|[\s(["'])[*_](?=\S)/gm, '$1')
    .replace(/(?<=\S)[*_](?=$|[\s.,;:!?)\]"'])/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '');

interface Section {
  readonly heading: string | undefined;
  /** The text under the heading (or the whole thought, when it has none), markdown and all. */
  readonly body: string;
}

const sections = (text: string): Section[] => {
  const result: Array<{ heading: string | undefined; lines: string[] }> = [{ heading: undefined, lines: [] }];
  for (const line of text.split('\n')) {
    const heading = headingOf(line);
    if (heading !== undefined) {
      result.push({ heading, lines: [] });
    } else {
      result.at(-1)!.lines.push(line);
    }
  }
  return result
    .filter((section, index) => index > 0 || section.lines.some((line) => line.trim() !== ''))
    .map((section) => ({ heading: section.heading, body: section.lines.join('\n') }));
};

/** Whether a thought shows anything: thinking sent only as a signature is empty. */
export const isBlankThought = (text: string): boolean => oneLine(stripMarkdown(text)) === '';

/** The first sentence of `text`, as one line. */
const firstSentence = (text: string): string => {
  const plain = oneLine(stripMarkdown(text.split(/\n\s*\n/).find((paragraph) => paragraph.trim() !== '') ?? ''));
  const end = /[.!?…](?=\s|$)/.exec(plain);
  return end ? plain.slice(0, end.index + (end[0] === '.' ? 0 : 1)) : plain;
};

/** What a finished thought was about: its first heading, else its first sentence. */
export const thoughtHeadline = (text: string): string => {
  const headed = sections(text).find((section) => section.heading !== undefined);
  return headed?.heading ?? firstSentence(text);
};

/** `Thought for 14s`; `Thought briefly` under a second; `Thought` when the time is not known. */
export const thoughtDuration = (ms: number | undefined): string => {
  if (ms === undefined) {
    return 'Thought';
  }
  if (ms < 1000) {
    return 'Thought briefly';
  }
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `Thought for ${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `Thought for ${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
};

/** A finished thought: `✻ Thought for 14s · Planning the site structure`, cut to `width`. */
export const formatThoughtRow = (text: string, durationMs: number | undefined, width: number): Line => {
  const headline = thoughtHeadline(text);
  return fitLine([
    seg('✻ ', 'accent', { fg: THOUGHT.glyph }),
    seg(thoughtDuration(durationMs), 'muted'),
    ...(headline ? [seg(' · ', 'muted', { fg: THOUGHT.faint }), seg(headline, 'muted', { italic: true })] : []),
  ], width);
};

/** Rows of an unfolded thought's text at most; the rest is counted. */
export const OPEN_THOUGHT_ROWS = 20;
const OPEN_INDENT = 2;

/** A thought's text as rows to read: markdown dropped, wrapped, paragraphs kept apart by one blank row. */
const thoughtBody = (text: string, width: number): string[] => {
  const rows: string[] = [];
  const lines = text.split('\n');
  // The heading it opens with is the headline on the row above: not said twice.
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first >= 0 && headingOf(lines[first]!) !== undefined && headingOf(lines[first]!) === thoughtHeadline(text)) {
    lines.splice(0, first + 1);
  }
  for (const line of stripMarkdown(lines.join('\n')).split('\n')) {
    const plain = oneLine(line);
    if (plain === '') {
      if (rows.length > 0 && rows.at(-1) !== '') {
        rows.push('');
      }
      continue;
    }
    rows.push(...wrapText(plain, width));
  }
  while (rows.at(-1) === '') {
    rows.pop();
  }
  return rows;
};

/** One wrap per thought (keyed by its block) and width: an open thought is drawn on every frame it changes in. */
const bodies = new WeakMap<object, { readonly text: string; readonly width: number; readonly rows: readonly string[] }>();

/**
 * A finished thought unfolded: its row, then all of its text, muted and in
 * italics, indented under it; past OPEN_THOUGHT_ROWS rows, how many more.
 */
export const formatOpenThought = (text: string, durationMs: number | undefined, width: number, memo?: object): Line[] => {
  const room = Math.max(8, width - OPEN_INDENT);
  const cached = memo ? bodies.get(memo) : undefined;
  const rows = cached?.text === text && cached.width === room ? cached.rows : thoughtBody(text, room);
  if (memo && rows !== cached?.rows) {
    bodies.set(memo, { text, width: room, rows });
  }
  const shown = rows.length > OPEN_THOUGHT_ROWS ? rows.slice(0, OPEN_THOUGHT_ROWS) : rows;
  const hidden = rows.length - shown.length;
  const pad = seg(' '.repeat(OPEN_INDENT));
  return [
    formatThoughtRow(text, durationMs, width),
    ...shown.map((row): Line => (row === '' ? [] : fitLine([pad, seg(row, 'muted', { italic: true })], width))),
    ...(hidden > 0 ? [fitLine([pad, seg(`… ${hidden} more line${hidden === 1 ? '' : 's'}`, 'muted')], width)] : []),
  ];
};

// ─── Live ───────────────────────────────────────────────────────────────────

const mix = (a: Rgb, b: Rgb, t: number): Rgb => ({
  r: Math.round(a.r + (b.r - a.r) * t),
  g: Math.round(a.g + (b.g - a.g) * t),
  b: Math.round(a.b + (b.b - a.b) * t),
});

/** The colour at `t` (0–1) along the shimmer's stops. */
const shimmerAt = (t: number): Rgb => {
  const scaled = Math.min(1, Math.max(0, t)) * (SHIMMER.length - 1);
  const index = Math.min(SHIMMER.length - 2, Math.floor(scaled));
  return mix(SHIMMER[index]!, SHIMMER[index + 1]!, scaled - index);
};

/** Cells past the text the band travels before it comes round again. */
const SHIMMER_GAP = 8;

/**
 * `text` in the shimmer's colours at spinner tick `tick`: the gradient runs
 * across a window a little wider than the text and slides one character
 * right per tick, so the bright band moves along it and comes round again.
 * Below 256 colours: the accent alone, no shimmer.
 */
export const shimmer = (text: string, tick: number, depth: ColorDepth | undefined, style: Omit<Segment, 'text' | 'tone' | 'fg'> = {}): Segment[] => {
  if (depth === 'ansi16' || depth === 'none') {
    return [seg(text, 'accent', style)];
  }
  const characters = Array.from(text);
  const period = characters.length + SHIMMER_GAP;
  const shift = ((tick % period) + period) % period;
  return characters.map((character, index) =>
    seg(character, 'accent', { ...style, fg: shimmerAt((((index - shift) % period) + period) % period / (period - 1)) }));
};

export interface LiveThought {
  /** The latest heading so far; `Thinking` before the first. */
  readonly headline: string;
  /** The text after that heading, as one line, markdown dropped. */
  readonly tail: string;
}

/** What the live rows show of a thought so far. */
export const liveThought = (text: string): LiveThought => {
  const last = sections(text).at(-1);
  return {
    headline: last?.heading ?? 'Thinking',
    tail: last ? oneLine(stripMarkdown(last.body)) : '',
  };
};

const TAIL_INDENT = 2;
const CURSOR = ' ▍';

/** What a live thought's rows need, worked out once per text and width. */
interface LiveParse {
  readonly text: string;
  readonly width: number;
  readonly blank: boolean;
  readonly headline: string;
  readonly rows: readonly string[];
}

/** One parse per thought (keyed by its block): the rows are drawn again on every spinner tick. */
const parses = new WeakMap<object, LiveParse>();

const parseLive = (text: string, width: number): LiveParse => {
  if (isBlankThought(text)) {
    return { text, width, blank: true, headline: '', rows: [] };
  }
  const { headline, tail } = liveThought(text);
  return { text, width, blank: false, headline, rows: tail === '' ? [] : wrapText(tail, width).slice(-2) };
};

/**
 * A thought as it streams: `✻ <headline>` shimmering, and under it the last
 * two lines of what follows the headline, the newest muted with `▍` after
 * it, the older fainter. Nothing while the thought is blank.
 */
export const formatLiveThought = (text: string, width: number, tick: number, depth: ColorDepth | undefined, memo?: object): Line[] => {
  const room = Math.max(8, width - TAIL_INDENT - CURSOR.length);
  // The same text (the same string while no chunk came) at the same width: parsed and wrapped already.
  const cached = memo ? parses.get(memo) : undefined;
  const parse = cached?.text === text && cached.width === room ? cached : parseLive(text, room);
  if (memo && parse !== cached) {
    parses.set(memo, parse);
  }
  if (parse.blank) {
    return [];
  }
  const { headline, rows } = parse;
  const lines: Line[] = [fitLine([seg('✻ ', 'accent'), ...shimmer(headline, tick, depth, { bold: true })], width)];
  rows.forEach((row, index) => {
    const newest = index === rows.length - 1;
    lines.push(fitLine([
      seg(' '.repeat(TAIL_INDENT)),
      newest
        ? seg(row + CURSOR, 'muted', { italic: true })
        : seg(row, 'muted', { italic: true, fg: THOUGHT.faint }),
    ], width));
  });
  return lines;
};
