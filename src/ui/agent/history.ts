import type { ThreadEvent, ThreadEventOf, ToolCall } from '../../protocol/schema.js';
import type { PaintRow } from '../../render/live-region.js';
import type { ColorDepth } from '../../render/sgr.js';
import { displayWidth, truncateEnd } from '../../render/text-width.js';
import { formatSummary, formatToolSummary, relativeTime, UNKNOWN_AGENT, type FormatContext } from './format.js';
import { fitLine, oneLine, seg, type Line } from './lines.js';
import { lineToPaintRow } from './paint-line.js';
import { layoutMarkdown, rowsToText } from './static-render.js';
import { formatThoughtRow, isBlankThought } from './thought.js';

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
  /** Tool calls beyond this many are counted, not listed. */
  readonly maxTools?: number;
  readonly now?: number;
}

/** A tool call or a thought, in the order the turn showed them. */
type Step = { readonly type: 'tool'; readonly id: string } | { readonly type: 'thought'; readonly messageId: string; text: string };

interface Exchange {
  prompt: string;
  tools: ToolCall[];
  steps: Step[];
  /** The last message of the turn: its answer. */
  answer: string;
  ended: ThreadEventOf<'turn.ended'> | undefined;
}

/** The last turn of a thread's events, reduced to what history shows. */
const lastExchange = (events: readonly ThreadEvent[]): Exchange | undefined => {
  let exchange: Exchange | undefined;
  let messageId: string | undefined;
  const tools = new Map<string, ToolCall>();
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        exchange = { prompt: event.text, tools: [], steps: [], answer: '', ended: undefined };
        messageId = undefined;
        tools.clear();
        break;
      case 'message.chunk':
        if (exchange && event.kind === 'thought') {
          const last = exchange.steps.at(-1);
          const thought = last?.type === 'thought' && last.messageId === event.messageId
            ? last
            : exchange.steps.find((step) => step.type === 'thought' && step.messageId === event.messageId && event.replace);
          if (thought?.type === 'thought') {
            thought.text = event.replace ? event.text : thought.text + event.text;
          } else {
            exchange.steps.push({ type: 'thought', messageId: event.messageId, text: event.text });
          }
          break;
        }
        if (!exchange || event.kind !== 'text') {
          break;
        }
        // `replace`: the message's whole text so far, not more of it.
        exchange.answer = event.messageId === messageId && !event.replace ? exchange.answer + event.text : event.text;
        messageId = event.messageId;
        break;
      case 'tool.updated':
        if (exchange) {
          if (!tools.has(event.tool.id)) {
            exchange.tools.push(event.tool);
            exchange.steps.push({ type: 'tool', id: event.tool.id });
          } else {
            exchange.tools[exchange.tools.findIndex((tool) => tool.id === event.tool.id)] = event.tool;
          }
          tools.set(event.tool.id, event.tool);
        }
        break;
      case 'turn.ended':
        if (exchange) {
          exchange.ended = event;
        }
        break;
      default:
        break;
    }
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

/**
 * A past exchange printed statically, for when the user switches to an old
 * thread: a header rule, the request, one row per tool call, and the answer
 * cut to about 20 rows. Returns text ready to write to the terminal, each
 * row ending in CRLF.
 */
export const renderHistory = async (events: readonly ThreadEvent[], options: HistoryOptions): Promise<string> => {
  const now = options.now ?? Date.now();
  const maxAnswerRows = options.maxAnswerRows ?? 20;
  const maxTools = options.maxTools ?? 6;
  const agentName = oneLine(options.agentName) || UNKNOWN_AGENT;
  const context: FormatContext = { cwd: options.cwd, home: options.home, width: options.width, agentName, spinner: '·' };
  const rows: PaintRow[] = [lineToPaintRow(headerRule({ ...options, agentName }, now))];
  const exchange = lastExchange(events);
  if (!exchange) {
    rows.push(lineToPaintRow([seg('Nothing here yet.', 'muted')]));
    return rowsToText(rows, options.colorDepth);
  }

  rows.push(lineToPaintRow(fitLine([seg(':: ', 'accent', { bold: true }), seg(oneLine(exchange.prompt))], options.width)));

  const shownTools = exchange.tools.length > maxTools ? exchange.tools.slice(0, maxTools - 1) : exchange.tools;
  // Tool calls with the thoughts between them, in order, up to the last tool shown when some are cut.
  let toolsShown = 0;
  for (const step of exchange.steps) {
    if (step.type === 'thought') {
      if (!isBlankThought(step.text)) {
        rows.push(lineToPaintRow(formatThoughtRow(step.text, undefined, options.width), options.colorDepth));
      }
      continue;
    }
    if (toolsShown === shownTools.length) {
      break;
    }
    rows.push(lineToPaintRow(formatToolSummary(shownTools[toolsShown++]!, context)));
  }
  if (shownTools.length < exchange.tools.length) {
    rows.push(lineToPaintRow([seg(`  … ${exchange.tools.length - shownTools.length} more tool calls`, 'muted')]));
  }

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
    const summary = formatSummary(exchange.ended, { toolCount: exchange.tools.length, produced: exchange.tools.length > 0 || exchange.answer.trim() !== '', noticed: false }, context);
    rows.push(...summary.map((line) => lineToPaintRow(line, options.colorDepth)));
  }
  return rowsToText(rows, options.colorDepth);
};
