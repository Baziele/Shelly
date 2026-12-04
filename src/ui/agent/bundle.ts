import { formatTool } from './format.js';
import { fitLine, lineWidth, padLine, seg, type Line, type Segment } from './lines.js';
import { STEP } from './palette.js';
import {
  deepRow,
  deltaSegments,
  errorLines,
  isRunning,
  onBackground,
  panelStepRow,
  producingLines,
  spread,
  stepInfo,
  stepOutcome,
  stepTime,
  type StepContext,
} from './steps.js';
import { formatLiveThought, formatOpenThought, formatThoughtRow } from './thought.js';
import { stepEnd, stepStart, type StepBlock, type ThoughtBlock, type ToolBlock } from './turn-model.js';

/*
 * A bundle: a run of tool calls and the thoughts between them (everything
 * between two pieces of answer text), drawn as one piece. While it runs it
 * is unfolded in the live region, a header and a row per step on a panel,
 * a thought as its `✻ Thought` row (shimmering while it streams); once it
 * is done it goes to scrollback folded, as one row that says what its tool
 * calls did in words:
 *
 *   ▸ 5 steps  ran mkdir · read package.json · wrote isa.js, style.css    +272   37s
 *
 * `N steps` counts the tool calls; the time spans every step, thoughts too.
 * Steps that failed are never hidden: their rows (and errors) follow the
 * folded row.
 */

/** Steps shown in a running bundle at most; the earlier ones are counted. */
export const MAX_LIVE_STEPS = 8;
/** Cells left of a bundle's panel, and right of it. */
const PANEL_INDENT = 2;
/** The summary is not worth showing in fewer cells than this: the totals and time give way first. */
const MIN_SUMMARY = 12;
/** A thought's `✻` sits in the column of a step's kind glyph: under its status and the gap after it. */
const THOUGHT_INDENT = 4;

export interface BundleTotals {
  readonly added: number;
  readonly removed: number;
  /** From the first step's start to the last one's end (or now). */
  readonly ms: number;
}

export class Bundle {
  /** The tool calls, without the thoughts between them. */
  readonly tools: readonly ToolBlock[];

  /**
   * `steps`: the tool calls and thoughts, in order. `running`: the bundle
   * is still in the live region, unfolded (a step runs, or another may
   * join it).
   */
  constructor(readonly steps: readonly StepBlock[], readonly running: boolean) {
    this.tools = steps.filter((step): step is ToolBlock => step.kind === 'tool');
  }

  totals(context: StepContext): BundleTotals {
    let added = 0;
    let removed = 0;
    let start = Infinity;
    let end = -Infinity;
    for (const step of this.steps) {
      if (step.kind === 'tool') {
        const info = stepInfo(step, context);
        added += info.added;
        removed += info.removed;
      }
      start = Math.min(start, stepStart(step));
      end = Math.max(end, stepEnd(step, context.now));
    }
    return { added, removed, ms: Number.isFinite(start) ? Math.max(0, end - start) : 0 };
  }

  /** `3 steps`, `1 step`: the tool calls. */
  private get count(): string {
    return `${this.tools.length} step${this.tools.length === 1 ? '' : 's'}`;
  }

  /** Steps the user should still see once the bundle is folded: those that failed, were rejected, or were stopped. */
  get unsettled(): ToolBlock[] {
    return this.tools.filter((step) => stepOutcome(step) !== 'done');
  }

  /**
   * What the steps did, in words: grouped by verb in the order each verb
   * first appears, the names after it, groups set apart by a faint `·`.
   */
  summary(context: StepContext): Line {
    const groups: Array<{ readonly verb: string; readonly names: string[] }> = [];
    for (const step of this.tools) {
      const info = stepInfo(step, context);
      let group = groups.find((candidate) => candidate.verb === info.summaryVerb);
      if (!group) {
        group = { verb: info.summaryVerb, names: [] };
        groups.push(group);
      }
      if (!group.names.includes(info.name)) {
        group.names.push(info.name);
      }
    }
    return groups.flatMap((group, index) => [
      ...(index > 0 ? [seg(' · ', 'muted', { fg: STEP.faint })] : []),
      ...(group.verb ? [seg(`${group.verb} `, 'muted')] : []),
      seg(group.names.join(', ')),
    ]);
  }

  /** The bundle done: one row, then the rows of steps that failed. */
  folded(context: StepContext): Line[] {
    const { width } = context;
    const totals = this.totals(context);
    const label: Line = [seg('▸', 'accent'), seg(` ${this.count}`, undefined, { bold: true }), seg('  ')];

    const count = (outcome: ReturnType<typeof stepOutcome>): number => this.tools.filter((step) => stepOutcome(step) === outcome).length;
    const failed = count('failed');
    const rejected = count('rejected');
    const stopped = count('stopped');
    const notes: Segment[] = [
      ...(failed > 0 ? [seg(` · ${failed} failed`, 'error')] : []),
      ...(rejected > 0 ? [seg(` · ${rejected} rejected`, 'muted')] : []),
      ...(stopped > 0 ? [seg(` · ${stopped} stopped`, 'muted')] : []),
    ];

    const delta = deltaSegments(totals.added, totals.removed);
    const time: Line = context.untimed ? [] : [seg(stepTime(totals.ms), 'muted')];
    // The totals give way first when the row is narrow, then the time.
    const candidates: Line[] = [[...delta, ...(delta.length > 0 && time.length > 0 ? [seg('   ')] : []), ...time], time, []];
    const fixed = lineWidth(label) + lineWidth(notes);
    const right = candidates.find((candidate) => width - fixed - lineWidth(candidate) - 2 >= MIN_SUMMARY) ?? [];
    const room = Math.max(1, width - fixed - (right.length > 0 ? lineWidth(right) + 2 : 0));
    const left: Line = [...label, ...fitLine(this.summary(context), room), ...notes];
    const rows: Line[] = [spread(left, right, width, 0)];

    const inner = panelWidth(width);
    for (const step of this.unsettled) {
      rows.push(indent(panelStepRow(step, context, inner)));
      rows.push(...errorLines(step, context, inner).map(indent));
    }
    return rows;
  }

  /**
   * The bundle unfolded: a header, then each step on a panel. A running
   * step shows what it produces under it, a failed one its error.
   * `openStep` (an index into the steps) shows that step's details too.
   */
  unfolded(context: StepContext, openStep?: number): Line[] {
    return this.unfoldedLayout(context, openStep).lines;
  }

  /**
   * The steps that take the focus in an unfolded bundle, by index: those
   * shown (a running one shows its last few), but a thought still streaming.
   */
  get shownSteps(): number[] {
    const first = this.firstShown;
    return this.steps.flatMap((step, index) => (index >= first && (step.kind === 'tool' || step.final) ? [index] : []));
  }

  private get firstShown(): number {
    // A long run shows its last steps while it runs: the live region is short.
    return this.running ? Math.max(0, this.steps.length - MAX_LIVE_STEPS) : 0;
  }

  /** As unfolded(), with the row each step's row is on (`stepRows[index]`, -1 for a step not shown). */
  unfoldedLayout(context: StepContext, openStep?: number): { readonly lines: Line[]; readonly stepRows: number[] } {
    const { width } = context;
    const totals = this.totals(context);
    const delta = deltaSegments(totals.added, totals.removed);
    const header = spread(
      [seg('▾', 'accent'), seg(` ${this.count}${this.running ? ' so far' : ''}`, undefined, { bold: true })],
      [...delta, ...(delta.length > 0 ? [seg('   ')] : []), seg(stepTime(totals.ms), 'muted')],
      width,
    );
    const rows: Line[] = [header];
    const stepRows: number[] = this.steps.map(() => -1);
    const inner = panelWidth(width);

    const first = this.firstShown;
    if (first > 0) {
      rows.push(indent(deepRow([seg(`  ⋯ ${first} earlier step${first === 1 ? '' : 's'}`, 'muted')], inner)));
    }
    this.steps.forEach((step, index) => {
      if (index < first) {
        return;
      }
      if (step.kind === 'thought') {
        if (!step.final) {
          rows.push(...liveThoughtRows(step, context, inner).map(indent));
          return;
        }
        stepRows[index] = rows.length;
        rows.push(indent(thoughtRow(step, inner)));
        if (index === openStep) {
          const body = formatOpenThought(step.text, step.durationMs, inner - THOUGHT_INDENT - 1, step).slice(1);
          rows.push(...body.map((line) => indent(deepRow([seg(' '.repeat(THOUGHT_INDENT)), ...line], inner))));
        }
        return;
      }
      stepRows[index] = rows.length;
      rows.push(indent(panelStepRow(step, context, inner)));
      if (index === openStep) {
        const details = formatTool(step.tool, { ...context, width: inner }, { stopped: step.stopped, permission: step.permission }).slice(1);
        rows.push(...details.map((line) => indent(deepRow(line, inner))));
      } else if (isRunning(step)) {
        rows.push(...producingLines(step, context, inner).map(indent));
      }
      if (index !== openStep) {
        rows.push(...errorLines(step, context, inner).map(indent));
      }
    });
    return { lines: rows, stepRows };
  }
}

/** A finished thought as a row on the panel: `✻ Thought for 3s · <headline>`, under the steps' glyphs. */
const thoughtRow = (step: ThoughtBlock, width: number): Line =>
  onBackground(padLine([seg(' '.repeat(THOUGHT_INDENT)), ...formatThoughtRow(step.text, step.durationMs, width - THOUGHT_INDENT - 1)], width), STEP.panel);

/** A thought streaming in a running bundle: its shimmering headline on the panel, its last lines under it. */
const liveThoughtRows = (step: ThoughtBlock, context: StepContext, width: number): Line[] =>
  formatLiveThought(step.text, width - THOUGHT_INDENT - 1, context.tick ?? 0, context.colorDepth, step).map((line, index) => {
    const row: Line = [seg(' '.repeat(THOUGHT_INDENT)), ...line];
    return index === 0 ? onBackground(padLine(row, width), STEP.panel) : deepRow(row, width);
  });

/** The panel's width at `width` cells: an indent each side, but never too narrow to read. */
const panelWidth = (width: number): number => Math.max(Math.min(width, 20), width - 2 * PANEL_INDENT);

const indent = (line: Line): Line => [seg(' '.repeat(PANEL_INDENT)), ...line];
