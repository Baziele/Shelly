import { RGBA, StyledText, TextAttributes, type TextChunk } from '@opentui/core';
import type { ColorDepth } from '../../render/sgr.js';
import { theme, type Tone } from '../theme.js';
import type { Line, Segment } from './lines.js';
import { resolveColors, type ResolvedColor } from './palette.js';

const TONE_COLORS: Record<Tone, RGBA> = {
  text: theme.text,
  accent: theme.accent,
  fast: theme.fast,
  muted: theme.muted,
  success: theme.success,
  error: theme.error,
  warning: theme.warning,
};

const rgba = (color: ResolvedColor): RGBA =>
  typeof color === 'number' ? RGBA.fromIndex(color) : RGBA.fromInts(color.r, color.g, color.b);

const toChunk = (segment: Segment, depth: ColorDepth | undefined): TextChunk => {
  let attributes = 0;
  if (segment.bold) {
    attributes |= TextAttributes.BOLD;
  }
  if (segment.italic) {
    attributes |= TextAttributes.ITALIC;
  }
  if (segment.strike) {
    attributes |= TextAttributes.STRIKETHROUGH;
  }
  const colors = resolveColors(segment, depth);
  return {
    __isChunk: true,
    text: segment.text,
    fg: colors.fg ? rgba(colors.fg) : TONE_COLORS[segment.tone ?? 'text'],
    ...(colors.bg ? { bg: rgba(colors.bg) } : {}),
    attributes,
  };
};

/**
 * Lines as OpenTUI text, one row each. `depth` decides which explicit
 * colours are kept (see `resolveColors`): pass it for lines that may hold
 * code or diffs.
 */
export const toStyledText = (lines: readonly Line[], depth?: ColorDepth): StyledText => {
  const chunks: TextChunk[] = [];
  lines.forEach((line, index) => {
    if (index > 0) {
      chunks.push({ __isChunk: true, text: '\n' });
    }
    chunks.push(...line.map((segment) => toChunk(segment, depth)));
  });
  return new StyledText(chunks);
};
