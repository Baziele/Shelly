import type { ThreadEvent, ThreadEventOf } from '../../protocol/schema.js';
import type { PaintRow } from '../../render/live-region.js';
import type { ColorDepth } from '../../render/sgr.js';
import { displayWidth, truncateEnd } from '../../render/text-width.js';
import { Bundle } from './bundle.js';
import { formatSummary, relativeTime, UNKNOWN_AGENT } from './format.js';
import { fitLine, oneLine, seg, type Line } from './lines.js';
import { lineToPaintRow } from './paint-line.js';
import { layoutMarkdown, rowsToText } from './static-render.js';
import { foldedStep, type StepContext } from './steps.js';
import { formatThoughtRow } from './thought.js';
import { TurnModel, type Item } from './turn-model.js';

export interface HistoryOptions {
  readonly agentName: string;
  /** The thread's title, for the header rule. */
  readonly title: string;
  /** When the thread was last active (epoch ms). */
  readonly updatedAt: number;
  readonly cwd: string;
  readonly home: string;
  readonly width: number;
  readonly colorDepth: ColorDepth;
  /** The answer is cut after this many rows. */
  readonly maxAnswerRows?: number;
  /** The thoughts and steps above the answer are cut after this many rows. */
  readonly maxStepRows?: number;
  readonly now?: number;
}

interface Exchange {
  prompt: string;
  /** The turn's events, from its start: replayed through a TurnModel for its thoughts and steps. */
  events: ThreadEvent[];
  /** The last message of the turn: its answer. */
  answer: string;
  ended: ThreadEventOf<'turn.ended'> | undefined;
}

/** The last turn of a thread's events, reduced to what history shows. */
const lastExchange = (events: readonly ThreadEvent[]): Exchange | undefined => {
  let exchange: Exchange | undefined;
  let messageId: string | undefined;
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        exchange = { prompt: event.text, events: [], answer: '', ended: undefined };
        messageId = undefined;
        break;
      case 'message.chunk':
        if (!exchange || event.kind !== 'text') {
          break;
        }
        // `replace`: the message's whole text so far, not more of it.
        exchange.answer = event.messageId === messageId && !event.replace ? exchange.answer + event.text : event.text;
        messageId = event.messageId;
        break;
      case 'turn.ended':
        if (exchange) {
          exchange.ended = event;
        }
        break;
      default:
        break;
    }
    exchange?.events.push(event);
  }
  return exchange;
};

/**
 * The first `maxRows` rows of an answer, and about how many it has in all.
 * A long answer is laid out only as far as it is shown: its source is cut at
 * a blank line well past what fills `maxRows`, and the rest is counted by
 * its non-blank source lines.
 */
const layoutAnswerStart = async (answer: string, width: number, maxRows: number, colorDepth: ColorDepth): Promise<{ rows: PaintRow[]; totalRows: number }> => {
  const lines = answer.split('\n');
  const budget = maxRows * 4;
  if (lines.length > budget) {
    const blank = lines.lastIndexOf('', budget);
    const end = blank > maxRows ? blank : budget;
    const start = await layoutMarkdown(lines.slice(0, end).join('\n'), width, maxRows, colorDepth);
    if (start.totalRows >= maxRows) {
      const rest = lines.slice(end).filter((line) => line.trim() !== '').length;
      return { rows: start.rows, totalRows: start.totalRows + rest };
    }
  }
  return layoutMarkdown(answer, width, maxRows, colorDepth);
};

/** `── “title” · claude · 2h ago ─────` across the width. */
const headerRule = (options: HistoryOptions, now: number): Line => {
  const meta = ` · ${options.agentName} · ${relativeTime(options.updatedAt, now)} `;
  const room = Math.max(4, options.width - displayWidth(meta) - 3 - 4);
  const title = `“${truncateEnd(oneLine(options.title), room)}”`;
  const used = 3 + displayWidth(title) + displayWidth(meta);
  return fitLine([
    seg('── ', 'muted'),
    seg(title, undefined, { bold: true }),
    seg(meta, 'muted'),
    seg('─'.repeat(Math.max(2, options.width - used)), 'muted'),
  ], options.width);
};

/** A piece of the steps section: its rows, and how many tool calls it shows. */
interface Piece {
  readonly lines: Line[];
  readonly steps: number;
}

/**
 * A turn's thoughts and tool calls as the live view leaves them in
 * scrollback: a run of tool calls and the thoughts between them as a
 * folded bundle (with its failed steps under it), a lone tool as its step
 * row (with its error, if it failed), thoughts with no tool call near them
 * as their rows. Text and notices between them are not shown, but split
 * runs as they did live.
 */
const pieces = (items: readonly Item[], context: StepContext): Piece[] => items.flatMap((item): Piece[] => {
  if (item.kind === 'block') {
    return item.block.kind === 'thought' ? [{ lines: [formatThoughtRow(item.block.text, undefined, context.width)], steps: 0 }] : [];
  }
  const lines = item.steps.length === 1 ? foldedStep(item.tools[0]!, context) : new Bundle(item.steps, false).folded(context);
  return [{ lines, steps: item.tools.length }];
});

/**
 * The pieces' rows, cut after whole pieces to `maxRows`, the rest counted:
 * `… 3 more steps`. Cutting a row short of the limit beats a lone row
 * after the note.
 */
const cutPieces = (shown: readonly Piece[], maxRows: number): Line[] => {
  const all = shown.flatMap((piece) => piece.lines);
  if (all.length <= maxRows + 1) {
    return all;
  }
  const lines: Line[] = [];
  let index = 0;
  while (index < shown.length && lines.length + shown[index]!.lines.length <= maxRows) {
    lines.push(...shown[index++]!.lines);
  }
  if (index === 0) {
    // A piece taller than the whole section (a bundle with many failed steps): its top.
    lines.push(...shown[index++]!.lines.slice(0, maxRows));
  }
  const rest = shown.slice(index);
  const steps = rest.reduce((sum, piece) => sum + piece.steps, 0);
  const more = steps > 0 ? `${steps} more step${steps === 1 ? '' : 's'}` : `${rest.length} more thought${rest.length === 1 ? '' : 's'}`;
  lines.push([seg(`… ${more}`, 'muted')]);
  return lines;
};

/**
 * A past exchange printed statically, for when the user switches to an old
 * thread: a header rule, the request, its thoughts and steps as the live
 * view left them (cut to about 12 rows), and the answer cut to about 20
 * rows. Stored events carry no times, so thoughts and steps show none.
 * Returns text ready to write to the terminal, each row ending in CRLF.
 */
export const renderHistory = async (events: readonly ThreadEvent[], options: HistoryOptions): Promise<string> => {
  const now = options.now ?? Date.now();
  const maxAnswerRows = options.maxAnswerRows ?? 20;
  const maxStepRows = options.maxStepRows ?? 12;
  const agentName = oneLine(options.agentName) || UNKNOWN_AGENT;
  const context: StepContext = { cwd: options.cwd, home: options.home, width: options.width, agentName, spinner: '·', now, untimed: true };
  const rows: PaintRow[] = [lineToPaintRow(headerRule({ ...options, agentName }, now))];
  const exchange = lastExchange(events);
  if (!exchange) {
    rows.push(lineToPaintRow([seg('Nothing here yet.', 'muted')]));
    return rowsToText(rows, options.colorDepth);
  }

  rows.push(lineToPaintRow(fitLine([seg(':: ', 'accent', { bold: true }), seg(oneLine(exchange.prompt))], options.width)));

  // The turn's events go through the live view's TurnModel, so its thoughts and runs of tools are the same.
  const model = new TurnModel();
  exchange.events.forEach((event) => model.apply(event));
  const steps = cutPieces(pieces(model.items(), context), maxStepRows);
  rows.push(...steps.map((line) => lineToPaintRow(fitLine(line, options.width), options.colorDepth)));
  const toolCount = model.blocks.filter((block) => block.kind === 'tool').length;

  if (exchange.answer.trim()) {
    const answer = await layoutAnswerStart(exchange.answer, options.width, maxAnswerRows + 1, options.colorDepth);
    // Cutting a row short of the limit beats a lone row after the note.
    const cut = answer.totalRows > maxAnswerRows + 1 ? maxAnswerRows : answer.totalRows;
    if (rows.length > 2) {
      rows.push([]);
    }
    rows.push(...answer.rows.slice(0, cut));
    if (cut < answer.totalRows) {
      rows.push(lineToPaintRow([seg(`… (${answer.totalRows - cut} more lines)`, 'muted')]));
    }
  }

  if (exchange.ended) {
    rows.push([]);
    const summary = formatSummary(exchange.ended, { toolCount, produced: toolCount > 0 || exchange.answer.trim() !== '', noticed: false }, context);
    rows.push(...summary.map((line) => lineToPaintRow(line, options.colorDepth)));
  }
  return rowsToText(rows, options.colorDepth);
};
