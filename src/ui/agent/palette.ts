import type { ColorDepth } from '../../render/sgr.js';
import type { Tone } from '../theme.js';
import type { Rgb, Segment } from './lines.js';

/*
 * Explicit colours for code and diffs. The rest of the UI keeps to the
 * terminal's palette (theme.ts); code is the one place where a fixed scheme
 * reads better than the user's eight colours. Values are One Dark-ish, tuned
 * for dark backgrounds. Every syntax colour comes with a tone that stands in
 * for it on 16-colour terminals and without colour.
 */

/**
 * `#rrggbb` as a colour. `soft`: a tint, shown only at 256 colours and
 * above. `ansi256`: the 256-palette entry to show it as there.
 */
export const rgb = (hex: string, options: { readonly soft?: boolean; readonly ansi256?: number } = {}): Rgb => {
  const value = Number.parseInt(hex.replace(/^#/, ''), 16);
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
    ...(options.soft ? { soft: true } : {}),
    ...(options.ansi256 !== undefined ? { ansi256: options.ansi256 } : {}),
  };
};

/**
 * A soft background tint. The 256-palette has nothing as faint (its
 * darkest colours are #5f0000 and kin; the nearest entry of a faint tint is
 * grey, which says nothing about adding or removing), so each tint names the
 * entry other diff tools use there.
 */
const tint = (hex: string, ansi256: number): Rgb => rgb(hex, { soft: true, ansi256 });

export type SyntaxKind =
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'function'
  | 'property'
  | 'punctuation'
  | 'tag'
  | 'attribute';

/** A syntax colour, and the tone that stands in for it below 256 colours. */
export interface SyntaxStyle {
  readonly fg: Rgb;
  readonly tone?: Tone;
  readonly italic?: boolean;
}

export const SYNTAX: Readonly<Record<SyntaxKind, SyntaxStyle>> = {
  keyword: { fg: rgb('#c678dd'), tone: 'accent' },
  string: { fg: rgb('#98c379'), tone: 'success' },
  comment: { fg: rgb('#7f848e'), tone: 'muted', italic: true },
  number: { fg: rgb('#d19a66'), tone: 'warning' },
  function: { fg: rgb('#61afef') },
  property: { fg: rgb('#e5c07b') },
  punctuation: { fg: rgb('#9da5b4') },
  tag: { fg: rgb('#e06c75'), tone: 'error' },
  attribute: { fg: rgb('#d19a66'), tone: 'warning' },
};

export const DIFF = {
  /** Code on a tinted row: the tint is dark, so the text is set light whatever the terminal's own colours. */
  text: rgb('#d6d6d6'),
  addRow: tint('#0f2a19', 22),
  addWord: tint('#1c4a2b', 28),
  removeRow: tint('#35121a', 52),
  removeWord: tint('#5c1d28', 88),
  /** The empty side of a split row whose other side has a line. */
  filler: tint('#16181d', 234),
  gutter: rgb('#4a4a4a'),
  separator: rgb('#3a3d45'),
  addSign: rgb('#7ec699'),
  removeSign: rgb('#e06c75'),
} as const;

/**
 * Tool steps and bundles. A step's kind glyph has its own colour (a tone
 * stands in for it below 256 colours); a bundle's steps sit on a panel, and
 * what a running step produces on a deeper one. Panels are soft tints, so
 * they are dropped on 16-colour terminals.
 */
export const STEP = {
  panel: tint('#0e1015', 233),
  panelDeep: tint('#08090c', 232),
  /** Separators between the groups of a bundle's summary. */
  faint: rgb('#4a4a4a'),
  execute: rgb('#e0a36b'),
  read: rgb('#6cb0f0'),
  write: rgb('#7ec699'),
  edit: rgb('#e5c07b'),
  search: rgb('#56b6c2'),
} as const;

/** A colour as drawn: RGB, or (a number) an entry of the 256-colour palette. */
export type ResolvedColor = Rgb | number;

/** The colours a segment is drawn with at `depth`; undefined: the tone's (or the default). */
export interface ResolvedColors {
  readonly fg: ResolvedColor | undefined;
  readonly bg: ResolvedColor | undefined;
}

const at256 = (color: Rgb | undefined): ResolvedColor | undefined => color?.ansi256 ?? color;

const NO_COLORS: ResolvedColors = { fg: undefined, bg: undefined };

/**
 * A segment's explicit colours at `depth`. In truecolor they are used as
 * they are; at 256 colours, as the palette entry a colour names, else the
 * nearest (the painter finds it). On 16-colour terminals a foreground gives
 * way to the segment's tone, so text keeps to the user's palette, and soft
 * tints are dropped: the nearest base colour would turn a faint green row
 * into a loud green block. Without colour, nothing is kept. An unknown depth
 * keeps everything.
 */
export const resolveColors = (segment: Segment, depth: ColorDepth | undefined): ResolvedColors => {
  if (!segment.fg && !segment.bg) {
    return NO_COLORS;
  }
  switch (depth) {
    case 'none':
      return NO_COLORS;
    case 'ansi16':
      return { fg: undefined, bg: segment.bg?.soft ? undefined : segment.bg };
    case 'ansi256':
      return { fg: at256(segment.fg), bg: at256(segment.bg) };
    default:
      return { fg: segment.fg, bg: segment.bg };
  }
};
