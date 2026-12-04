/** A small line diff for showing an edit inline: counts and the first changed lines. */

export interface DiffLine {
  readonly kind: 'context' | 'add' | 'remove';
  readonly text: string;
  /** The line's number in the old text: set on context and removed lines. */
  readonly oldLine?: number;
  /** The line's number in the new text: set on context and added lines. */
  readonly newLine?: number;
}

/** Where the texts start in their files: the first line's number on each side. */
export interface DiffStart {
  readonly old: number;
  readonly new: number;
}

const FROM_THE_TOP: DiffStart = { old: 1, new: 1 };

/**
 * Above this many cells in the comparison table (about 500 × 500 changed
 * lines), the middle is shown as replaced outright: a finer diff of a
 * rewrite that size is not worth a frame.
 */
const MAX_TABLE_CELLS = 250_000;

const splitLines = (text: string): string[] => {
  if (text === '') {
    return [];
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
};

/**
 * Lines of `oldText` (null for a new file) changed into `newText`, in order,
 * numbered from `start` (an edit's snippet starts where it is in the file).
 */
export const diffLines = (oldText: string | null, newText: string, start: DiffStart = FROM_THE_TOP): DiffLine[] =>
  numberLines(unnumberedDiff(oldText, newText), start);

const numberLines = (lines: readonly DiffLine[], start: DiffStart): DiffLine[] => {
  let oldLine = start.old;
  let newLine = start.new;
  return lines.map((line): DiffLine => {
    switch (line.kind) {
      case 'context':
        return { ...line, oldLine: oldLine++, newLine: newLine++ };
      case 'remove':
        return { ...line, oldLine: oldLine++ };
      case 'add':
        return { ...line, newLine: newLine++ };
    }
  });
};

const unnumberedDiff = (oldText: string | null, newText: string): DiffLine[] => {
  const before = splitLines(oldText ?? '');
  const after = splitLines(newText);

  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start++;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }

  const result: DiffLine[] = before.slice(0, start).map((text) => ({ kind: 'context', text }));
  const oldMiddle = before.slice(start, endBefore);
  const newMiddle = after.slice(start, endAfter);

  if (oldMiddle.length * newMiddle.length > MAX_TABLE_CELLS) {
    result.push(...oldMiddle.map((text): DiffLine => ({ kind: 'remove', text })));
    result.push(...newMiddle.map((text): DiffLine => ({ kind: 'add', text })));
  } else {
    result.push(...longestCommonSubsequenceDiff(oldMiddle, newMiddle));
  }

  result.push(...before.slice(endBefore).map((text): DiffLine => ({ kind: 'context', text })));
  return result;
};

const longestCommonSubsequenceDiff = (before: string[], after: string[]): DiffLine[] => {
  const rows = before.length;
  const cols = after.length;
  // lengths[i * (cols + 1) + j]: LCS length of before[i:] and after[j:].
  const lengths = new Uint32Array((rows + 1) * (cols + 1));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      lengths[i * (cols + 1) + j] = before[i] === after[j]
        ? lengths[(i + 1) * (cols + 1) + j + 1]! + 1
        : Math.max(lengths[(i + 1) * (cols + 1) + j]!, lengths[i * (cols + 1) + j + 1]!);
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      result.push({ kind: 'context', text: before[i]! });
      i++;
      j++;
    } else if (lengths[(i + 1) * (cols + 1) + j]! >= lengths[i * (cols + 1) + j + 1]!) {
      result.push({ kind: 'remove', text: before[i]! });
      i++;
    } else {
      result.push({ kind: 'add', text: after[j]! });
      j++;
    }
  }
  while (i < rows) {
    result.push({ kind: 'remove', text: before[i++]! });
  }
  while (j < cols) {
    result.push({ kind: 'add', text: after[j++]! });
  }
  return result;
};

export interface DiffStats {
  readonly added: number;
  readonly removed: number;
}

export const diffStats = (lines: readonly DiffLine[]): DiffStats => ({
  added: lines.filter((line) => line.kind === 'add').length,
  removed: lines.filter((line) => line.kind === 'remove').length,
});

/** A run of changes with the unchanged lines around them: `lines[start]` up to `lines[end]`. */
export interface Hunk {
  readonly start: number;
  readonly end: number;
}

/**
 * The hunks of a diff: each run of changes with up to `context` unchanged
 * lines on either side, runs that close merged into one.
 */
export const diffHunks = (lines: readonly DiffLine[], context: number): Hunk[] => {
  const hunks: Hunk[] = [];
  lines.forEach((line, index) => {
    if (line.kind === 'context') {
      return;
    }
    const start = Math.max(0, index - context);
    const end = Math.min(lines.length, index + context + 1);
    const last = hunks.at(-1);
    if (last && start <= last.end) {
      hunks[hunks.length - 1] = { start: last.start, end: Math.max(last.end, end) };
    } else {
      hunks.push({ start, end });
    }
  });
  return hunks;
};

const cache = new WeakMap<object, { readonly start: DiffStart; readonly lines: readonly DiffLine[] }>();

/**
 * `diffLines` for a tool's diff content, computed once per content object
 * (and start): a running tool is formatted again on every spinner frame.
 */
export const diffOf = (
  content: { readonly oldText: string | null; readonly newText: string },
  start: DiffStart = FROM_THE_TOP,
): readonly DiffLine[] => {
  const cached = cache.get(content);
  if (cached && cached.start.old === start.old && cached.start.new === start.new) {
    return cached.lines;
  }
  const lines = diffLines(content.oldText, content.newText, start);
  cache.set(content, { start, lines });
  return lines;
};
