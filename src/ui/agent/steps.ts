import * as nodePath from 'node:path';
import type { ToolCall, ToolContent } from '../../protocol/schema.js';
import type { ColorDepth } from '../../render/sgr.js';
import { displayWidth } from '../../render/text-width.js';
import type { Tone } from '../theme.js';
import { highlightCodeLine, languageForPath } from './code-highlight.js';
import { diffOf, diffStats } from './diff.js';
import {
  commandTitle,
  firstErrorLine,
  formatDuration,
  formatTool,
  shortenPath,
  shortenPathsIn,
  tidyTitle,
  type FormatContext,
  type PathContext,
} from './format.js';
import { fitLine, lineWidth, oneLine, padLine, sanitizeText, seg, type Line, type Rgb, type Segment } from './lines.js';
import { STEP, SYNTAX } from './palette.js';
import { toolDuration, type ToolBlock } from './turn-model.js';

/*
 * A tool call as a step: one row that says what it did, in words.
 *
 *   ✓ $ Ran      pnpm test --filter profile                   0.4s
 *   ✓ ◎ Read     src/pages/Profile.tsx                     38 lines
 *   ✓ ~ Edited   src/pages/Profile.tsx                        +4 −1
 *
 * Status, the kind's glyph in its colour, a verb, the target (a path with
 * its directory muted, a command coloured like shell, a search pattern)
 * and, at the right edge, what it came to. A step alone (a run of one tool)
 * keeps its details under it as before; steps in a bundle sit on a panel
 * (see bundle.ts).
 */

export type StepKind = 'execute' | 'read' | 'write' | 'edit' | 'search' | 'fetch' | 'delete' | 'move' | 'other';

interface KindLook {
  readonly glyph: string;
  readonly color?: Rgb;
  readonly tone: Tone;
  /** As shown on a step's row; undefined: the row shows the tool's title instead. */
  readonly verb?: string;
}

const LOOK: Readonly<Record<StepKind, KindLook>> = {
  execute: { glyph: '$', color: STEP.execute, tone: 'warning', verb: 'Ran' },
  read: { glyph: '◎', color: STEP.read, tone: 'fast', verb: 'Read' },
  write: { glyph: '+', color: STEP.write, tone: 'success', verb: 'Wrote' },
  edit: { glyph: '~', color: STEP.edit, tone: 'warning', verb: 'Edited' },
  search: { glyph: '⌕', color: STEP.search, tone: 'fast', verb: 'Searched' },
  fetch: { glyph: '•', tone: 'muted', verb: 'Fetched' },
  delete: { glyph: '•', tone: 'muted', verb: 'Deleted' },
  move: { glyph: '•', tone: 'muted', verb: 'Moved' },
  other: { glyph: '•', tone: 'muted' },
};

/** Cells the verb takes on a step's row: the longest verb and a space. */
const VERB_CELLS = 9;
/** Lines of what a running step produces, shown under it. */
const TAIL_LINES = 3;

/** What a tool did, worked out once per version of its block. */
export interface StepInfo {
  readonly kind: StepKind;
  /** The verb on the row, or the tool's title when its kind has none. */
  readonly verb: string;
  /** What it acted on, styled. Empty when the verb is the title. */
  readonly target: Line;
  /** For a bundle's summary: the lowercase verb (empty for a title) and a short name. */
  readonly summaryVerb: string;
  readonly name: string;
  readonly added: number;
  readonly removed: number;
  /** A read's lines, a new file's lines so far, or a search's matches. */
  readonly count: number | undefined;
  /** A failed tool's first line that reads like an error. */
  readonly error: string | undefined;
  /** The file it writes or edits, for highlighting what it produces. */
  readonly path: string | undefined;
}

const textOf = (content: readonly ToolContent[]): string =>
  content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n');

const diffsOf = (content: readonly ToolContent[]) =>
  content.flatMap((item) => (item.type === 'diff' ? [item] : []));

const nonEmptyLines = (text: string): string[] =>
  sanitizeText(text).split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '');

const lineCount = (text: string): number => {
  const trimmed = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  return trimmed === '' ? 0 : trimmed.split('\n').length;
};

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** A file title's path: `Read src/a.ts (1 - 40)`, `Write src/b.ts`, `Edit c.md`. */
const FILE_TITLE = /^(?:read|write|edit|delete|create|move)\s+(.+?)(?:\s+\((?:\d+ - \d+|from line \d+)\))?$/i;

/** The file a tool acts on, made safe to show (it comes from the agent). */
const pathOf = (tool: ToolCall): string | undefined => {
  const path = tool.locations[0]?.path ?? diffsOf(tool.content)[0]?.path ?? FILE_TITLE.exec(oneLine(tool.title))?.[1]?.replace(/^`|`$/g, '');
  return path === undefined ? undefined : oneLine(path) || undefined;
};

/** A path as a target: its directory muted, its name in the text colour. */
export const pathTarget = (path: string, context: PathContext): Line => {
  const shown = shortenPath(path, context);
  const cut = shown.lastIndexOf('/') + 1;
  return [...(cut > 0 ? [seg(shown.slice(0, cut), 'muted')] : []), seg(shown.slice(cut))];
};

const basename = (path: string): string => nodePath.basename(path) || path;

/**
 * A command coloured like shell: its first word blue and bold, flags orange,
 * quoted strings green. Below 256 colours the flags and strings keep a tone.
 */
export const highlightCommand = (command: string): Line => {
  const segments: Segment[] = [];
  const tokens = command.match(/"(?:[^"\\]|\\.)*"?|'[^']*'?|\s+|[^\s"']+/g) ?? [];
  let expectCommand = true;
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      segments.push(seg(token));
      continue;
    }
    if (/^["']/.test(token)) {
      segments.push(seg(token, SYNTAX.string.tone, { fg: SYNTAX.string.fg }));
      expectCommand = false;
    } else if (/^(?:&&|\|\||\||;|&)$/.test(token)) {
      segments.push(seg(token, 'muted'));
      expectCommand = true;
    } else if (expectCommand && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      segments.push(seg(token, 'muted'));
    } else if (expectCommand) {
      segments.push(seg(token, undefined, { bold: true, fg: SYNTAX.function.fg }));
      expectCommand = false;
    } else if (/^-/.test(token)) {
      segments.push(seg(token, SYNTAX.number.tone, { fg: SYNTAX.number.fg }));
    } else {
      segments.push(seg(token));
    }
  }
  return segments;
};

/** A command's name for a summary: its first word that is not a variable, without its directory. */
const commandName = (command: string): string => {
  const word = command.split(/\s+/).find((candidate) => candidate !== '' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) ?? command;
  return basename(word.replace(/^["']|["']$/g, ''));
};

/**
 * A search's pattern and where it looked, from its title: Claude Code
 * titles Grep as the grep command (`grep -n "pattern" src`) and Glob as
 * `Find \`src\` \`*.ts\``.
 */
export const searchOf = (title: string): { readonly pattern: string; readonly path?: string } | undefined => {
  const text = oneLine(title);
  const grep = /"((?:[^"\\]|\\.)*)"(?:\s+([^"\s][^"]*))?$/.exec(text);
  if (/^(?:grep|rg)\b/.test(text) && grep) {
    return { pattern: grep[1]!.replace(/\\(.)/g, '$1'), ...(grep[2] ? { path: grep[2].trim() } : {}) };
  }
  const find = /^(?:find|glob)\s+(.+)$/i.exec(text);
  if (find) {
    const spans = [...find[1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
    const parts = spans.length > 0 ? spans : find[1]!.split(/\s+/);
    return parts.length > 1 ? { pattern: parts.at(-1)!, path: parts[0]! } : { pattern: parts[0]! };
  }
  const quoted = /^search\s+"(.+)"$/i.exec(text);
  return quoted ? { pattern: quoted[1]! } : undefined;
};

/** Tools a `search` names by the count on its first line: `Found 3 files`, `No matches found`. */
const searchCount = (text: string): number => {
  const lines = nonEmptyLines(text);
  const first = lines[0]?.trim() ?? '';
  if (/^no (?:matches|files|results)\b/i.test(first)) {
    return 0;
  }
  const found = /^(?:found\s+)?(\d+)\s+(?:files?|matches?|results?|lines?)\b/i.exec(first);
  return found ? Number(found[1]) : lines.length;
};

const kindOf = (tool: ToolCall): StepKind => {
  switch (tool.kind) {
    case 'execute':
    case 'read':
    case 'search':
    case 'fetch':
    case 'delete':
    case 'move':
      return tool.kind;
    case 'edit': {
      const diff = diffsOf(tool.content)[0];
      if (diff) {
        return diff.oldText === null ? 'write' : 'edit';
      }
      return /^(?:write|create)\b/i.test(oneLine(tool.title)) ? 'write' : 'edit';
    }
    default:
      return 'other';
  }
};

const describe = (tool: ToolCall, context: PathContext): StepInfo => {
  const kind = kindOf(tool);
  const look = LOOK[kind];
  const text = textOf(tool.content);
  const diffs = diffsOf(tool.content);
  let added = 0;
  let removed = 0;
  for (const diff of diffs) {
    const stats = diffStats(diffOf(diff));
    added += stats.added;
    removed += stats.removed;
  }
  const error = tool.status === 'failed' ? firstErrorLine(tool) : undefined;
  const base = {
    kind,
    verb: look.verb ?? tidyTitle(tool.title, context),
    summaryVerb: (look.verb ?? '').toLowerCase(),
    added,
    removed,
    count: undefined as number | undefined,
    error: error && shortenPathsIn(error, context),
    path: undefined as string | undefined,
  };
  const titled = (): StepInfo => ({ ...base, verb: tidyTitle(tool.title, context), summaryVerb: '', target: [], name: tidyTitle(tool.title, context) });

  switch (kind) {
    case 'execute': {
      const command = commandTitle(tool.title, context);
      if (command === undefined) {
        return { ...base, target: [seg(tidyTitle(tool.title, context), 'muted')], name: 'a command' };
      }
      const shown = shortenPathsIn(command, context);
      return { ...base, target: highlightCommand(shown), name: commandName(shown) };
    }
    case 'search': {
      const search = searchOf(tool.title);
      const count = tool.status === 'completed' && text.trim() ? searchCount(text) : undefined;
      if (!search) {
        return { ...base, count, target: [seg(tidyTitle(tool.title, context))], name: tidyTitle(tool.title, context) };
      }
      const where = search.path ? [seg(' in ', 'muted'), seg(shortenPathsIn(search.path, context), 'muted')] : [];
      return { ...base, count, target: [seg(search.pattern), ...where], name: `"${search.pattern}"` };
    }
    case 'fetch': {
      const title = oneLine(tool.title);
      const url = /^fetch\s+(\S+)/i.exec(title)?.[1];
      if (url) {
        let name = url;
        try {
          name = new URL(url).host || url;
        } catch {
          // Not a URL after all: named as it is.
        }
        return { ...base, target: [seg(url)], name };
      }
      return titled();
    }
    case 'read':
    case 'write':
    case 'edit':
    case 'delete':
    case 'move': {
      const path = pathOf(tool);
      if (!path || kind === 'move') {
        return titled();
      }
      const count = kind === 'read'
        ? (tool.status === 'completed' && text.trim() ? lineCount(sanitizeText(text)) : undefined)
        : kind === 'write' && diffs[0] ? lineCount(diffs[0].newText) : undefined;
      return { ...base, count, path, target: pathTarget(path, context), name: basename(shortenPath(path, context)) };
    }
    case 'other':
      return titled();
  }
};

const described = new WeakMap<ToolBlock, { readonly version: number; readonly cwd: string; readonly info: StepInfo }>();

/** What a step did: worked out once per version of its block (a running bundle is drawn on every spinner frame). */
export const stepInfo = (block: ToolBlock, context: PathContext): StepInfo => {
  const cached = described.get(block);
  if (cached && cached.version === block.version && cached.cwd === context.cwd) {
    return cached.info;
  }
  const info = describe(block.tool, context);
  described.set(block, { version: block.version, cwd: context.cwd, info });
  return info;
};

// ─── Rows ───────────────────────────────────────────────────────────────────

/** A step's time: tenths under ten seconds (`0.4s`), then whole seconds, then minutes. */
export const stepTime = (ms: number): string => {
  if (ms < 10_000) {
    return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  }
  return formatDuration(ms);
};

/** `+46`, `+5 −2`: only the counts that say something. */
export const deltaSegments = (added: number, removed: number): Segment[] => [
  ...(added > 0 ? [seg(`+${added}`, 'success')] : []),
  ...(removed > 0 ? [seg(`−${removed}`, 'error')] : []),
].flatMap((count, index) => (index === 0 ? [count] : [seg(' '), count]));

export const isRunning = (block: ToolBlock): boolean => !block.final && !block.stopped;

const rejected = (block: ToolBlock): boolean => block.permission === null || (block.permission?.startsWith('reject') ?? false);

/** How a step ended, for a bundle's summary: a prompt cancelled by the turn's end counts as stopped. */
export const stepOutcome = (block: ToolBlock): 'running' | 'done' | 'failed' | 'rejected' | 'stopped' => {
  if (block.stopped || block.permission === null) {
    return 'stopped';
  }
  if (block.permission?.startsWith('reject')) {
    return 'rejected';
  }
  if (!block.final) {
    return 'running';
  }
  return block.tool.status === 'failed' ? 'failed' : 'done';
};

/** The step's status: done, running, waiting, failed or stopped. */
const statusGlyph = (block: ToolBlock, spinner: string): Segment => {
  if (block.stopped) {
    return seg('◼', 'muted');
  }
  switch (block.tool.status) {
    case 'pending':
      return seg('○', 'muted');
    case 'in_progress':
      return seg(spinner, 'warning');
    case 'completed':
      return seg('✓', 'success');
    case 'failed':
      return seg('✗', 'error');
  }
};

const PERMISSION_NOTE = {
  allow_once: 'allowed once',
  allow_always: 'always allowed',
  reject_once: 'rejected',
  reject_always: 'always rejected',
} as const;

/**
 * What a step came to, for the right edge: `+5 −2`, `38 lines`, `4 matches`, `0.4s`.
 * `now` undefined: no times are known, and none is shown.
 */
export const stepMeta = (block: ToolBlock, info: StepInfo, now: number | undefined): Segment[] => {
  if (block.stopped) {
    return [seg('stopped', 'muted')];
  }
  if (block.permission === null) {
    return [seg('cancelled', 'muted')];
  }
  const note = block.permission ? [seg(` · ${PERMISSION_NOTE[block.permission]}`, 'muted')] : [];
  if (rejected(block)) {
    return [seg(PERMISSION_NOTE[block.permission!], 'muted')];
  }
  const { status } = block.tool;
  const time = now === undefined ? undefined : stepTime(toolDuration(block, now));
  let meta: Segment[] = [];
  switch (info.kind) {
    case 'write':
      meta = status === 'in_progress' || status === 'pending'
        ? (info.count !== undefined ? [seg(plural(info.count, 'line'), 'warning')] : [])
        : deltaSegments(info.added, info.removed);
      break;
    case 'edit':
      meta = deltaSegments(info.added, info.removed);
      break;
    case 'read':
      meta = info.count !== undefined ? [seg(plural(info.count, 'line'), 'muted')] : [];
      break;
    case 'search':
      meta = info.count !== undefined ? [seg(`${info.count} ${info.count === 1 ? 'match' : 'matches'}`, 'muted')] : [];
      break;
    default:
      meta = status === 'pending' || time === undefined ? [] : [seg(time, 'muted')];
  }
  return [...meta, ...note];
};

/** `left` and `right` across `width` cells: `left` is cut to keep `right`, unless that leaves it too little. */
export const spread = (left: Line, right: Line, width: number, minLeft = 12): Line => {
  const rightWidth = lineWidth(right);
  const keepRight = right.length > 0 && width - rightWidth - 2 >= Math.min(minLeft, lineWidth(left));
  if (!keepRight) {
    return fitLine(left, width);
  }
  const fitted = fitLine(left, width - rightWidth - 2);
  return [...fitted, seg(' '.repeat(width - lineWidth(fitted) - rightWidth)), ...right];
};

/** Every segment of `line` on `bg`, unless it has a background of its own. */
export const onBackground = (line: Line, bg: Rgb): Line => line.map((segment) => (segment.bg ? segment : { ...segment, bg }));

export interface StepContext extends FormatContext {
  /** The time now, for the durations of running steps. */
  readonly now: number;
  /** No times are known (history: stored events carry none): steps and bundles show none. */
  readonly untimed?: boolean;
  /** The spinner tick, for a thought streaming in a bundle (its headline shimmers). */
  readonly tick?: number;
  readonly colorDepth?: ColorDepth;
}

/** The body of a step's row (status, glyph, verb, target), and its meta, for laying out. */
const stepParts = (block: ToolBlock, context: StepContext, statusGap: string): { left: Line; right: Line } => {
  const info = stepInfo(block, context);
  const look = LOOK[info.kind];
  const glyph = seg(look.glyph, look.tone, { bold: true, ...(look.color ? { fg: look.color } : {}) });
  const verb: Segment[] = look.verb
    ? [seg(look.verb + ' '.repeat(Math.max(1, VERB_CELLS - displayWidth(look.verb))), 'muted')]
    : [seg(info.verb, block.tool.status === 'pending' ? 'muted' : undefined)];
  return {
    left: [statusGlyph(block, context.spinner), seg(statusGap), glyph, seg(' '), ...verb, ...info.target],
    right: stepMeta(block, info, context.untimed ? undefined : context.now),
  };
};

/** A step as a row on its own, `width` cells across. */
export const formatStepRow = (block: ToolBlock, context: StepContext): Line => {
  const { left, right } = stepParts(block, context, ' ');
  return spread(left, right, context.width);
};

/** A step as a row on a bundle's panel, `width` cells across. */
export const panelStepRow = (block: ToolBlock, context: StepContext, width: number): Line => {
  const { left, right } = stepParts(block, context, '  ');
  return onBackground(padLine(spread([seg(' '), ...left], [...right, seg(' ')], width), width), STEP.panel);
};

/**
 * A step on its own (a run of one tool): its row, then its details as a
 * tool's were before bundles: a command's last output lines, an edit's
 * diff, a failure's error.
 */
export const formatStep = (block: ToolBlock, context: StepContext): Line[] => [
  formatStepRow(block, context),
  ...formatTool(block.tool, context, { stopped: block.stopped, permission: block.permission }).slice(1),
];

/**
 * A step on its own, folded (it is done): its row, and for a failed one
 * its error under it, as a folded bundle shows its failed steps.
 */
export const foldedStep = (block: ToolBlock, context: StepContext): Line[] => {
  const info = stepInfo(block, context);
  const error = block.tool.status === 'failed' && !rejected(block) && info.error
    ? [fitLine([seg('    '), seg(info.error, 'error')], context.width)]
    : [];
  return [formatStepRow(block, context), ...error];
};

/** A row on the deeper panel under a step: what it produces, or its error. */
export const deepRow = (content: Line, width: number): Line => onBackground(padLine(content, width), STEP.panelDeep);

/**
 * What a running step is producing, as a few rows: a command's last output
 * lines, or the end of the file it writes, highlighted, with line numbers.
 */
export const producingLines = (block: ToolBlock, context: StepContext, width: number): Line[] => {
  // Drawn on every spinner frame; the output or file can be long, and only changes with the block.
  const cached = produced.get(block);
  if (cached && cached.version === block.version && cached.width === width) {
    return cached.lines;
  }
  const lines = produce(block, context, width);
  produced.set(block, { version: block.version, width, lines });
  return lines;
};

const produced = new WeakMap<ToolBlock, { readonly version: number; readonly width: number; readonly lines: Line[] }>();

const produce = (block: ToolBlock, context: StepContext, width: number): Line[] => {
  const info = stepInfo(block, context);
  if (info.kind === 'execute') {
    return nonEmptyLines(textOf(block.tool.content)).slice(-TAIL_LINES)
      .map((line) => deepRow([seg('    '), seg(line, 'muted')], width));
  }
  const diff = diffsOf(block.tool.content)[0];
  if (!diff || (info.kind !== 'write' && info.kind !== 'edit')) {
    return [];
  }
  const lines = sanitizeText(diff.newText).replace(/\n$/, '').split('\n');
  const tail = lines.slice(-TAIL_LINES);
  // A new file's lines are numbered from its top; an edit's from where it says it starts, if it does.
  const at = block.tool.locations.find((location) => location.line !== null)?.line ?? undefined;
  const first = diff.oldText === null ? lines.length - tail.length + 1 : at === undefined ? undefined : at + lines.length - tail.length;
  const language = languageForPath(diff.path);
  const gutter = first === undefined ? 0 : Math.max(3, String(first + tail.length - 1).length);
  return tail.map((line, index) => deepRow([
    seg('    '),
    ...(first === undefined ? [] : [seg(String(first + index).padStart(gutter), 'muted'), seg('  ')]),
    ...highlightCodeLine(line.replace(/\s+$/, ''), language),
  ], width));
};

/** A failed step's error, in red under it; none for a step the user rejected (its row says so). */
export const errorLines = (block: ToolBlock, context: StepContext, width: number): Line[] => {
  const info = stepInfo(block, context);
  if (block.tool.status !== 'failed' || rejected(block) || !info.error) {
    return [];
  }
  return [deepRow([seg('    '), seg(info.error, 'error')], width)];
};
