import type {
  PermissionOption,
  PlanEntry,
  ThreadEvent,
  ThreadEventOf,
  ToolCall,
} from '../../protocol/schema.js';
import { isBlankThought } from './thought.js';

/*
 * What a turn has shown so far, as an ordered list of blocks. Blocks become
 * final in any order (a tool can finish while text before it still streams),
 * but they reach scrollback in order: the stable prefix is the run of final
 * blocks at the front that has not been committed yet.
 */

export interface MessageBlock {
  readonly kind: 'message';
  readonly key: string;
  readonly messageId: string;
  text: string;
  final: boolean;
  version: number;
}

export interface ToolBlock {
  readonly kind: 'tool';
  readonly key: string;
  tool: ToolCall;
  final: boolean;
  /** The turn ended before the tool did. */
  stopped: boolean;
  /** How the user answered the permission prompt about this tool, if there was one. */
  permission?: PermissionOption['kind'] | null;
  /** When it was first seen, and when it started running (it may wait on a prompt first). */
  readonly seenAt: number;
  runningAt: number | undefined;
  /** When it finished (or the turn ended before it did). */
  endedAt: number | undefined;
  version: number;
}

/**
 * A run of thought chunks with one messageId. It is final once anything else
 * happens (text, a tool, a prompt, the turn ending), and then shows as one
 * row. A thought with nothing to show (thinking sent only as a signature)
 * never becomes a block.
 */
export interface ThoughtBlock {
  readonly kind: 'thought';
  readonly key: string;
  readonly messageId: string;
  text: string;
  /** When its first chunk came. */
  readonly startedAt: number;
  /** From its first chunk to when it became final; set once final. */
  durationMs: number | undefined;
  final: boolean;
  version: number;
}

export type LineBlockContent =
  | { readonly type: 'notice'; readonly level: 'info' | 'warning' | 'error'; readonly text: string }
  | { readonly type: 'mode'; readonly name: string }
  | { readonly type: 'permission'; readonly title: string; readonly outcome: PermissionOption['kind'] | null }
  | { readonly type: 'plan'; readonly entries: readonly PlanEntry[] }
  | {
    readonly type: 'summary';
    readonly ended: ThreadEventOf<'turn.ended'>;
    readonly toolCount: number;
    /** The turn showed text or a tool call. */
    readonly produced: boolean;
    /** It showed a notice. */
    readonly noticed: boolean;
  };

export interface LineBlock {
  readonly kind: 'line';
  readonly key: string;
  readonly content: LineBlockContent;
  readonly final: true;
  readonly version: 0;
}

export type Block = MessageBlock | ToolBlock | ThoughtBlock | LineBlock;

export type PermissionRequest = ThreadEventOf<'permission.requested'>;

/** What a bundle lists: its tool calls and the thoughts between them, in order. */
export type StepBlock = ToolBlock | ThoughtBlock;

/**
 * What the view draws as one piece: a block on its own, or a run of
 * tool calls and thoughts with at least one tool call in it (`steps`; its
 * tool calls are `tools`). Everything between two pieces of answer text is
 * one run: thoughts do not end one. A run of thoughts alone is a block per
 * thought. A run with more than one step is a bundle; a lone tool call
 * draws as a single step. A run is `closed` once nothing can join it:
 * something else follows it, or the turn is over. Its key is its first
 * block's, so it keeps it as it grows. Items cover `[start, end)` of the
 * blocks.
 */
export type Item =
  | { readonly kind: 'block'; readonly key: string; readonly block: Exclude<Block, ToolBlock>; readonly start: number; readonly end: number }
  | {
    readonly kind: 'tools';
    readonly key: string;
    readonly steps: readonly StepBlock[];
    readonly tools: readonly ToolBlock[];
    readonly closed: boolean;
    readonly start: number;
    readonly end: number;
  };

/** Whether an item can go to scrollback: a run only once it is closed and all of it is final. */
export const isItemFinal = (item: Item): boolean =>
  item.kind === 'block' ? item.block.final : item.closed && item.steps.every((step) => step.final);

const isStep = (block: Block | undefined): block is StepBlock => block?.kind === 'tool' || block?.kind === 'thought';

export type Phase =
  | { readonly type: 'starting' }
  | { readonly type: 'thinking' }
  | { readonly type: 'writing' }
  | { readonly type: 'running'; readonly tool: ToolCall }
  | { readonly type: 'waiting' }
  | { readonly type: 'stopping' }
  | { readonly type: 'ended' };

type Activity = { type: 'none' } | { type: 'thought' } | { type: 'text' } | { type: 'tool'; id: string };

/** The thought streaming now; its block appears once it has something to show. */
interface OpenThought {
  readonly messageId: string;
  readonly startedAt: number;
  text: string;
  block: ThoughtBlock | undefined;
}

export interface TurnModelOptions {
  /** The clock thoughts are timed by. */
  readonly now?: () => number;
}

export class TurnModel {
  readonly blocks: Block[] = [];
  /** Blocks before this index are in scrollback. */
  committed = 0;
  /** Nothing more will be added: the turn ended, or what is on screen was settled as it stands. */
  settled = false;
  /** The current plan, shown live; it is committed when the turn ends. */
  plan: readonly PlanEntry[] | undefined;
  /** Permission requests waiting for an answer, oldest first; the first is shown. */
  readonly permissions: PermissionRequest[] = [];
  startedAt: number | undefined;
  ended: ThreadEventOf<'turn.ended'> | undefined;
  stopping = false;

  private nextKey = 0;
  private openThought: OpenThought | undefined;
  private readonly now: () => number;
  private activity: Activity = { type: 'none' };
  private readonly toolIds = new Set<string>();
  /** Requests this client answered, so the daemon's echo of the answer adds nothing. */
  private readonly answered = new Set<string>();

  constructor(options: TurnModelOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  get toolCount(): number {
    return this.toolIds.size;
  }

  /** Index one past the last block that can be committed now: whole items only. */
  get stablePrefixEnd(): number {
    let end = this.committed;
    for (const item of this.items()) {
      if (!isItemFinal(item)) {
        break;
      }
      end = item.end;
    }
    return end;
  }

  /** The blocks not in scrollback yet, as items (see `Item`). */
  items(): Item[] {
    const items: Item[] = [];
    let index = this.committed;
    while (index < this.blocks.length) {
      const block = this.blocks[index]!;
      if (!isStep(block)) {
        items.push({ kind: 'block', key: block.key, block, start: index, end: index + 1 });
        index++;
        continue;
      }
      const start = index;
      while (index < this.blocks.length && isStep(this.blocks[index])) {
        index++;
      }
      const steps = this.blocks.slice(start, index) as StepBlock[];
      const tools = steps.filter((step): step is ToolBlock => step.kind === 'tool');
      if (tools.length === 0) {
        // Thoughts alone: each its own row.
        steps.forEach((thought, offset) => {
          items.push({ kind: 'block', key: thought.key, block: thought as ThoughtBlock, start: start + offset, end: start + offset + 1 });
        });
        continue;
      }
      items.push({ kind: 'tools', key: block.key, steps, tools, closed: index < this.blocks.length || this.settled, start, end: index });
    }
    return items;
  }

  /** Whether a gap row separates `item` from what is drawn above it (see hasGapBefore). */
  gapBefore(item: Item): boolean {
    const head = item.kind === 'block' ? item.block : item.tools[0]!;
    return hasGapBefore(this.shownAs(item.start - 1), head);
  }

  /**
   * The block at `index` as it was drawn, for the gap after it: a thought in
   * a run with a tool call was a row of its bundle, so it counts as a tool.
   * Scrollback never changes, so a run in it is looked at only up to `committed`.
   */
  private shownAs(index: number): Block | undefined {
    const block = this.blocks[index];
    if (block?.kind !== 'thought') {
      return block;
    }
    const limit = index < this.committed ? this.committed : this.blocks.length;
    for (let at = index - 1; at >= 0 && isStep(this.blocks[at]); at--) {
      if (this.blocks[at]!.kind === 'tool') {
        return this.blocks[at];
      }
    }
    for (let at = index + 1; at < limit && isStep(this.blocks[at]); at++) {
      if (this.blocks[at]!.kind === 'tool') {
        return this.blocks[at];
      }
    }
    return block;
  }

  get phase(): Phase {
    if (this.ended) {
      return { type: 'ended' };
    }
    if (this.stopping) {
      return { type: 'stopping' };
    }
    if (this.permissions.length > 0) {
      return { type: 'waiting' };
    }
    switch (this.activity.type) {
      case 'none':
        return this.startedAt === undefined ? { type: 'starting' } : { type: 'thinking' };
      case 'thought':
        return { type: 'thinking' };
      case 'text':
        return { type: 'writing' };
      case 'tool': {
        const block = this.findTool(this.activity.id);
        return block && !block.final ? { type: 'running', tool: block.tool } : { type: 'thinking' };
      }
    }
  }

  apply(event: ThreadEvent): void {
    if (this.ended && event.type !== 'mode.changed' && event.type !== 'notice') {
      return;
    }
    // The agent moving on ends the thought streaming now: text, a tool, the turn's end. A plan,
    // notice, mode change or permission event can arrive mid-thought, which then goes on.
    if ((event.type === 'message.chunk' && event.kind !== 'thought' && event.text !== '') || event.type === 'tool.updated' || event.type === 'turn.ended') {
      this.closeThought();
    }
    switch (event.type) {
      case 'turn.started':
        this.startedAt = event.at;
        return;
      case 'message.chunk':
        this.applyChunk(event);
        return;
      case 'tool.updated':
        this.applyTool(event.tool);
        return;
      case 'plan.updated':
        this.plan = event.entries;
        return;
      case 'permission.requested':
        if (!this.permissions.some((request) => request.requestId === event.requestId) && !this.answered.has(event.requestId)) {
          this.permissions.push(event);
        }
        return;
      case 'permission.resolved':
        this.resolvePermission(event.requestId, event.optionId);
        return;
      case 'mode.changed': {
        const mode = event.availableModes.find((candidate) => candidate.id === event.currentModeId);
        this.appendLine({ type: 'mode', name: mode?.name ?? event.currentModeId });
        return;
      }
      case 'notice':
        this.appendLine({ type: 'notice', level: event.level, text: event.text });
        return;
      case 'turn.ended':
        this.end(event);
        return;
    }
  }

  /** The user answered the first prompt here; it collapses at once, before the daemon confirms. */
  answer(requestId: string, optionId: string | null): void {
    this.resolvePermission(requestId, optionId);
    this.answered.add(requestId);
  }

  /** Blocks `[committed, end)` have reached scrollback. */
  markCommitted(end: number): void {
    this.committed = Math.max(this.committed, Math.min(end, this.blocks.length));
  }

  /** A chunk adds to its message, unless it is `replace`: the whole text so far (replayed after compaction). */
  private applyChunk(event: ThreadEventOf<'message.chunk'>): void {
    if (event.kind === 'thought') {
      this.applyThought(event);
      return;
    }

    if (event.text === '') {
      return;
    }
    this.activity = { type: 'text' };
    const last = this.blocks.at(-1);
    if (last?.kind === 'message' && last.messageId === event.messageId && !last.final && this.blocks.length > this.committed) {
      last.text = event.replace ? event.text : last.text + event.text;
      last.version++;
      return;
    }
    let text = event.text;
    if (event.replace) {
      const index = this.blocks.findLastIndex((block) => block.kind === 'message' && block.messageId === event.messageId);
      const earlier = this.blocks[index];
      if (earlier?.kind === 'message') {
        if (index >= this.committed) {
          earlier.text = event.text;
          earlier.version++;
          return;
        }
        // Already in scrollback, which never changes: show only what it lacks.
        text = event.text.startsWith(earlier.text) ? event.text.slice(earlier.text.length) : '';
        if (text === '') {
          return;
        }
      }
    }
    this.finalizeMessages();
    this.blocks.push({ kind: 'message', key: this.key(), messageId: event.messageId, text, final: false, version: 0 });
  }

  private applyThought(event: ThreadEventOf<'message.chunk'>): void {
    this.activity = { type: 'thought' };
    const open = this.openThought;
    if (open?.messageId === event.messageId) {
      open.text = event.replace ? event.text : open.text + event.text;
      this.showThought(open);
      return;
    }
    this.closeThought();
    if (event.replace) {
      // A thought shown before, replayed whole: update it while still on screen, else it was said.
      const earlier = this.blocks.findLast((block): block is ThoughtBlock => block.kind === 'thought' && block.messageId === event.messageId);
      if (earlier) {
        if (this.blocks.indexOf(earlier) >= this.committed && earlier.text !== event.text) {
          earlier.text = event.text;
          earlier.version++;
        }
        return;
      }
    }
    const thought: OpenThought = { messageId: event.messageId, startedAt: this.now(), text: event.text, block: undefined };
    this.openThought = thought;
    this.showThought(thought);
  }

  private showThought(thought: OpenThought): void {
    if (thought.block) {
      thought.block.text = thought.text;
      thought.block.version++;
      return;
    }
    if (isBlankThought(thought.text)) {
      return;
    }
    this.finalizeMessages();
    thought.block = {
      kind: 'thought', key: this.key(), messageId: thought.messageId, text: thought.text, startedAt: thought.startedAt, durationMs: undefined, final: false, version: 0,
    };
    this.blocks.push(thought.block);
  }

  /** The thought streaming now becomes final; a blank one leaves nothing behind. */
  private closeThought(): void {
    const thought = this.openThought;
    this.openThought = undefined;
    const block = thought?.block;
    if (!thought || !block) {
      return;
    }
    if (isBlankThought(block.text)) {
      // Replaced by blank text after it showed: it was never committed, as it was not final.
      this.blocks.splice(this.blocks.indexOf(block), 1);
      return;
    }
    block.final = true;
    block.durationMs = Math.max(0, this.now() - thought.startedAt);
    block.version++;
  }

  private applyTool(tool: ToolCall): void {
    this.activity = { type: 'tool', id: tool.id };
    const existing = this.findTool(tool.id);
    if (existing) {
      if (this.blocks.indexOf(existing) < this.committed) {
        return;
      }
      existing.tool = tool;
      existing.final = isToolDone(tool);
      this.stamp(existing);
      existing.version++;
      return;
    }
    this.toolIds.add(tool.id);
    this.finalizeMessages();
    const block: ToolBlock = {
      kind: 'tool', key: this.key(), tool, final: isToolDone(tool), stopped: false, seenAt: this.now(), runningAt: undefined, endedAt: undefined, version: 0,
    };
    this.stamp(block);
    this.blocks.push(block);
  }

  /** Note when a tool started running and when it finished, for its duration. */
  private stamp(block: ToolBlock): void {
    // A tool may go from pending straight to done: it then ran from when it was seen (or allowed).
    if (block.tool.status === 'in_progress' && block.runningAt === undefined) {
      block.runningAt = this.now();
    }
    if (block.final && block.endedAt === undefined) {
      block.endedAt = this.now();
    }
  }

  private resolvePermission(requestId: string, optionId: string | null): void {
    if (this.answered.has(requestId)) {
      return;
    }
    const index = this.permissions.findIndex((request) => request.requestId === requestId);
    if (index < 0) {
      return;
    }
    const [request] = this.permissions.splice(index, 1);
    const outcome = request!.options.find((candidate) => candidate.optionId === optionId)?.kind ?? null;

    // A prompt about a tool still on screen collapses into that tool's row.
    const tool = request!.toolCallId ? this.findTool(request!.toolCallId) : undefined;
    if (tool && this.blocks.indexOf(tool) >= this.committed) {
      tool.permission = outcome;
      // The wait for an answer is not the tool's own time.
      tool.runningAt ??= this.now();
      tool.version++;
      return;
    }
    this.finalizeMessages();
    this.blocks.push({
      kind: 'line',
      key: this.key(),
      content: { type: 'permission', title: request!.title, outcome },
      final: true,
      version: 0,
    });
  }

  private appendLine(content: LineBlockContent): void {
    this.finalizeMessages();
    this.blocks.push({ kind: 'line', key: this.key(), content, final: true, version: 0 });
  }

  /**
   * Make everything on screen final as it stands, without a summary: for a
   * view finished before its turn ended (the connection dropped, say).
   * Running tools show as stopped; open prompts as cancelled.
   */
  settle(): void {
    this.closeThought();
    this.finalizeMessages();
    for (const block of this.blocks.slice(this.committed)) {
      if (block.kind === 'tool' && !block.final) {
        block.final = true;
        block.stopped = true;
        block.endedAt = this.now();
        block.version++;
      }
    }
    this.settled = true;
    for (const request of [...this.permissions]) {
      this.resolvePermission(request.requestId, null);
    }
    if (this.plan && this.plan.length > 0) {
      this.insertPlan(this.plan);
    }
    this.plan = undefined;
  }

  /**
   * The plan goes to scrollback in its last state where it reads in order:
   * before the closing message still on screen (the conclusion comes after
   * the checklist it concludes), or at the end.
   */
  private insertPlan(entries: readonly PlanEntry[]): void {
    const last = this.blocks.at(-1);
    const line: LineBlock = { kind: 'line', key: this.key(), content: { type: 'plan', entries }, final: true, version: 0 };
    if (last?.kind === 'message' && this.blocks.length - 1 >= this.committed) {
      this.blocks.splice(this.blocks.length - 1, 0, line);
    } else {
      this.blocks.push(line);
    }
  }

  private end(event: ThreadEventOf<'turn.ended'>): void {
    this.settle();
    const produced = this.blocks.some((block) => block.kind === 'message' || block.kind === 'tool');
    const noticed = this.blocks.some((block) => block.kind === 'line' && block.content.type === 'notice');
    // A turn that ended normally with only a notice to show (say, that the agent gave no reply)
    // has said all there is: no footer, and no gap for one, before the prompt.
    if (!(event.stopReason === 'end_turn' && !produced && noticed)) {
      this.appendLine({ type: 'summary', ended: event, toolCount: this.toolCount, produced, noticed });
    }
    this.ended = event;
  }

  private finalizeMessages(): void {
    for (let index = this.blocks.length - 1; index >= this.committed; index--) {
      const block = this.blocks[index]!;
      if (block.kind === 'message' && !block.final) {
        block.final = true;
        block.version++;
      }
    }
  }

  private findTool(id: string): ToolBlock | undefined {
    for (let index = this.blocks.length - 1; index >= 0; index--) {
      const block = this.blocks[index]!;
      if (block.kind === 'tool' && block.tool.id === id) {
        return block;
      }
    }
    return undefined;
  }

  private key(): string {
    return `b${this.nextKey++}`;
  }
}

const isToolDone = (tool: ToolCall): boolean => tool.status === 'completed' || tool.status === 'failed';

/** When a tool started: when it began running, or when it was first seen if it never showed as running. */
export const toolStart = (block: ToolBlock): number => block.runningAt ?? block.seenAt;

/** When a step started: a tool call when it ran (see toolStart), a thought at its first chunk. */
export const stepStart = (step: StepBlock): number => (step.kind === 'tool' ? toolStart(step) : step.startedAt);

/** When a step ended, or `now` while it goes on. */
export const stepEnd = (step: StepBlock, now: number): number =>
  step.kind === 'tool' ? step.endedAt ?? now : step.durationMs === undefined ? now : step.startedAt + step.durationMs;

/** How long a tool ran (so far, while it runs). */
export const toolDuration = (block: ToolBlock, now: number): number =>
  Math.max(0, (block.endedAt ?? now) - toolStart(block));

/** Whether a gap row separates `block` from the one before it: prose and tool rows are set apart. */
export const hasGapBefore = (previous: Block | undefined, block: Block): boolean => {
  if (!previous) {
    return false;
  }
  if (block.kind === 'line' && (block.content.type === 'summary' || block.content.type === 'plan')) {
    return true;
  }
  return previous.kind === 'message' || block.kind === 'message' || previous.kind === 'thought' || block.kind === 'thought';
};
