import { BoxRenderable, TextRenderable, type SyntaxStyle } from '@opentui/core';
import type { ThreadEvent } from '../../protocol/schema.js';
import type { PaintFrame } from '../../render/inline-painter.js';
import { LiveRegion, type LiveRegionScreen, type PaintRow } from '../../render/live-region.js';
import type { ColorDepth } from '../../render/sgr.js';
import type { CursorPosition } from '../../terminal/cursor-report.js';
import { HeadlessRenderer } from '../headless-renderer.js';
import {
  SPINNER_INTERVAL_MS,
  formatBackgrounded,
  formatModeChange,
  formatNotice,
  formatPermission,
  formatPermissionOutcome,
  formatPlan,
  formatStatus,
  formatSummary,
  shortToolTitle,
  spinnerFrame,
  UNKNOWN_AGENT,
  type FormatContext,
} from './format.js';
import { resolveDiffLayout, type DiffLayout, type DiffLayoutSetting } from './diff-view.js';
import { parseKeys, PasteFilter, type Key } from './keys.js';
import { fitLine, oneLine, seg, type Line } from './lines.js';
import { createMarkdownStyle, MessageView, type StableSplit } from './message-view.js';
import { lineToPaintRow } from './paint-line.js';
import { toStyledText } from './styled.js';
import { formatLiveThought, formatOpenThought, formatThoughtRow } from './thought.js';
import { Bundle } from './bundle.js';
import { Folding, type FoldableItem, type FoldTarget } from './folding.js';
import { markFocusedRow } from './focus-row.js';
import { MOUSE_OFF, MOUSE_ON, takeMouseReports, isLeftPress } from './mouse.js';
import { foldedStep, formatStep, isRunning } from './steps.js';
import { isItemFinal, TurnModel, type Item, type LineBlock, type Phase, type PermissionRequest, type StepBlock } from './turn-model.js';

/**
 * The host terminal as the agent view uses it: its size, and output. It is
 * asked nothing, except where the cursor is after a resize while mouse
 * reporting is on (to tell which row a click lands on).
 */
export interface AgentViewHost extends LiveRegionScreen {
  /** Mouse reporting on or off; a host that has this keeps track, so it is always turned off. */
  setMouseReporting?(on: boolean): void;
  queryCursorPosition?(): Promise<CursorPosition>;
}

export interface AgentViewOptions {
  /** Shown in the status line and prompts: `Claude Code`. */
  readonly agentName: string;
  /** The shell's working directory; paths are shown relative to it. */
  readonly cwd: string;
  readonly home: string;
  /** Rows kept free above the live region. */
  readonly marginRows?: number;
  readonly now?: () => number;
  /** Timers for the spinner, the Esc hold and the resize fallback; tests pass fake ones. */
  readonly timers?: Partial<ViewTimers>;
  /** How edits are laid out (the `ui.diffLayout` setting); `auto` when not given. */
  readonly diffLayout?: DiffLayoutSetting;
  /** Report the mouse while the turn is shown, so a click opens and closes rows (the `ui.mouse` setting). */
  readonly mouse?: boolean;
}

export interface ViewTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const REAL_TIMERS: ViewTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

export type AgentAction =
  | { readonly type: 'answer'; readonly requestId: string; readonly optionId: string | null }
  | { readonly type: 'cancel' }
  | { readonly type: 'background' };

/** Frames are coalesced to at most one per this many milliseconds (about 60 fps). */
const FRAME_MS = 16;
/** Keys are ignored this long after a permission prompt appears, so a keystroke meant for something else cannot answer it. */
const PROMPT_ARM_MS = 300;
/** A lone ESC waits this long for the rest of an escape sequence split across reads. */
const ESCAPE_WAIT_MS = 40;
/** While the user is being asked, the status line (and its elapsed time) redraws once a second. */
const WAITING_REDRAW_MS = 1000;
/** A resize nobody passed on to relayout() is handled after the size has held still this long. */
const AUTO_RELAYOUT_MS = 150;
/** Frames drawn again because they came out at another width than the terminal's, at most, for one terminal width. */
const MAX_WIDTH_REDRAWS = 2;

/**
 * Whether a frame `frameWidth` cells wide should be drawn again for a
 * terminal `cols` wide: OpenTUI applies a resize only after the frame it is
 * drawing, so the first frame after one can still be at the old width.
 * Not for an empty frame (no width to go by), and not more than
 * MAX_WIDTH_REDRAWS times for one terminal width: a frame that keeps coming out at
 * another width is painted as it is (its rows are cut at the edge, never
 * wrapped), so drawing never stalls.
 */
export const redrawForWidth = (frameWidth: number, cols: number, redrawsSoFar: number): boolean =>
  frameWidth > 0 && frameWidth !== cols && redrawsSoFar < MAX_WIDTH_REDRAWS;
/** Longest finish() waits for the last frames before giving the terminal back anyway. */
const FINISH_TIMEOUT_MS = 2000;

type State = 'created' | 'running' | 'finishing' | 'done';

interface BlockViewBase {
  readonly key: string;
  readonly root: BoxRenderable;
  /** What the last sync showed: commits go by what was drawn, not by the model. */
  syncedFinal: boolean;
  syncedVersion: number;
  /** Blocks the view drew: a run of tools draws several. */
  syncedBlocks: number;
  syncedWidth: number;
  syncedSpinner: string;
  /** How it was drawn open or closed (see foldKey). */
  syncedFold: string;
  /** What the user can open and close about it, as last drawn; undefined when nothing. */
  fold: FoldableItem | undefined;
  /** A bundle's rows of its steps, by step (-1: not shown), as last drawn. */
  stepRows: readonly number[];
}

interface MessageBlockView extends BlockViewBase {
  readonly kind: 'message';
  readonly message: MessageView;
}

interface TextBlockView extends BlockViewBase {
  readonly kind: 'text';
  readonly text: TextRenderable;
}

type BlockView = MessageBlockView | TextBlockView;

/** The layout of one frame, read while OpenTUI hands the frame over. */
interface FrameSnapshot {
  readonly rows: PaintFrame['rows'];
  /** Cells across the frame: the width OpenTUI actually drew at. */
  readonly width: number;
  readonly height: number;
  readonly blocks: ReadonlyArray<{
    readonly key: string;
    readonly bottom: number;
    readonly final: boolean;
    /** Blocks of the model this piece drew: several for a run of tools. */
    readonly count: number;
    readonly split: StableSplit | undefined;
    readonly top: number;
    readonly fold: FoldableItem | undefined;
    readonly stepRows: readonly number[];
  }>;
}

/** A frame's pieces as the commit policy needs them. */
export interface CommitPiece {
  readonly bottom: number;
  readonly final: boolean;
  readonly count: number;
  readonly split: StableSplit | undefined;
  /** The user can open and close it. */
  readonly foldable: boolean;
}

export interface CommitPlan {
  /** Frame rows that go to scrollback. */
  readonly end: number;
  /** Pieces that go whole, and the model's blocks in them. */
  readonly pieces: number;
  readonly blocks: number;
  /** The piece after them gives up its finished part too. */
  readonly split: StableSplit | undefined;
}

/**
 * Which rows of a frame `height` rows tall go to scrollback. Final pieces
 * go in order, oldest first, never past one that is not final. From the
 * first piece the user can open and close on, they stay in the live region
 * while the frame fits in `maxLive` rows, and go, oldest first, only as far
 * as it takes to fit; pieces before it have nothing to open and go at once.
 * `flush` (the turn is over): every final piece goes.
 */
export const planCommit = (pieces: readonly CommitPiece[], height: number, maxLive: number, flush: boolean): CommitPlan => {
  const firstFoldable = pieces.findIndex((piece) => piece.foldable);
  const keep = (index: number, end: number): boolean =>
    !flush && firstFoldable >= 0 && index >= firstFoldable && height - end <= maxLive;
  let end = 0;
  let count = 0;
  let blocks = 0;
  for (const piece of pieces) {
    if (!piece.final || keep(count, end)) {
      break;
    }
    end = piece.bottom;
    count++;
    blocks += piece.count;
  }
  // A streaming message right after them can give up its finished blocks too.
  const streaming = pieces[count];
  let split: StableSplit | undefined;
  if (streaming?.split && streaming.split.row > end && !keep(count, end)) {
    split = streaming.split;
    end = streaming.split.row;
  }
  return { end, pieces: count, blocks, split };
};

/**
 * A running agent turn, drawn inline below the user's echoed request.
 * Finished output goes to scrollback in order; running tool calls, the
 * streaming paragraph, the plan, permission prompts and the status line stay
 * in a live region at the bottom that repaints in place.
 */
export class AgentView {
  private readonly model = new TurnModel({ now: () => this.now() });
  private readonly headless: HeadlessRenderer;
  private readonly region: LiveRegion;
  private readonly style: SyntaxStyle;
  private readonly root: BoxRenderable;
  private readonly blocksBox: BoxRenderable;
  private readonly extras: TextRenderable;
  private readonly views = new Map<string, BlockView>();
  /** What the user opened and closed, and where the focus is. */
  private readonly folding = new Folding();
  /** The target each live row (as last painted) opens and closes, for clicks. */
  private rowTargets: ReadonlyArray<FoldTarget | undefined> = [];
  /** The live rows last painted, without the focus mark, and how many of them are final: what Esc commits. */
  private lastLive: { readonly rows: readonly PaintRow[]; readonly final: number } = { rows: [], final: 0 };
  private mouseOn = false;
  /** The start of a mouse report cut off at the end of a read, waiting for the rest. */
  private mouseTail = '';
  private mouseTailTimer: unknown;
  /** A cursor report asked for, to place the live region on screen after a resize. */
  private askingWhere = false;
  /** The terminal did not answer: no more asking until the next resize (clicks do nothing meanwhile). */
  private whereUnanswered = false;
  private readonly listeners = new Set<(action: AgentAction) => void>();
  private readonly now: () => number;
  /** The agent's name as shown: it comes from config or the daemon, so it is sanitized. */
  private agentName: string;
  private diffLayoutSetting: DiffLayoutSetting;

  private state: State = 'created';
  /** Runs once start() has: what a finish() waiting for it to begin needs. */
  private onStart: (() => void) | undefined;
  /** Esc or Ctrl-C typed before the view started (the cursor report on its way): acted on at start. */
  private early: 'cancel' | 'background' | undefined;
  private started = false;
  private startedAt = 0;
  private bufferRows: number;
  private frameTimer: NodeJS.Timeout | undefined;
  private spinnerTimer: unknown;
  private readonly timers: ViewTimers;
  private autoRelayout: { timer: unknown; cols: number; rows: number } | undefined;
  private lastTickAt = 0;
  /** A frame was requested and has not been processed yet. */
  private awaitingFrame = false;
  /** Something changed while a frame was in flight. */
  private dirty = false;
  /** Frames drawn again for their width since the terminal became `cols` wide (see redrawForWidth). */
  private widthRedraws = { cols: 0, count: 0 };
  private selectedOption = 0;
  private shownRequestId: string | undefined;
  /** When the prompt on screen first showed; keys before PROMPT_ARM_MS after it are ignored. */
  private promptShownAt = 0;
  private readonly pastes: PasteFilter;
  private pendingEscape: unknown;
  /** The terminal size the live region was last laid out for; painting waits for relayout() after a resize. */
  private laidOutSize: { cols: number; rows: number };
  private lastSpinnerFrameAt = 0;
  private tickStartedAt = 0;
  private idleWaiters: Array<() => void> = [];
  private stats = { frames: 0, renderMs: 0, firstPaintMs: -1 };
  private released = false;

  constructor(
    private readonly host: AgentViewHost,
    private readonly colorDepth: ColorDepth,
    private readonly options: AgentViewOptions,
  ) {
    this.now = options.now ?? Date.now;
    // Methods are taken one by one (and bound): a timers object may be a class instance.
    const timers = options.timers;
    this.timers = {
      setTimeout: timers?.setTimeout?.bind(timers) ?? REAL_TIMERS.setTimeout,
      clearTimeout: timers?.clearTimeout?.bind(timers) ?? REAL_TIMERS.clearTimeout,
      setInterval: timers?.setInterval?.bind(timers) ?? REAL_TIMERS.setInterval,
      clearInterval: timers?.clearInterval?.bind(timers) ?? REAL_TIMERS.clearInterval,
    };
    this.pastes = new PasteFilter(this.now);
    this.agentName = oneLine(options.agentName) || UNKNOWN_AGENT;
    this.diffLayoutSetting = options.diffLayout ?? 'auto';
    this.bufferRows = this.baseBufferRows();
    this.laidOutSize = { ...host.size };
    this.headless = HeadlessRenderer.create({ width: host.size.cols, height: this.bufferRows });
    this.region = new LiveRegion(host, colorDepth, { marginRows: options.marginRows ?? 2 });
    this.style = createMarkdownStyle(this.headless.renderer);

    const renderer = this.headless.renderer;
    this.root = new BoxRenderable(renderer, { flexDirection: 'column', width: '100%', flexShrink: 0 });
    this.blocksBox = new BoxRenderable(renderer, { flexDirection: 'column', width: '100%', flexShrink: 0 });
    this.extras = new TextRenderable(renderer, { content: '', wrapMode: 'none', width: '100%', flexShrink: 0 });
    this.root.add(this.blocksBox);
    this.root.add(this.extras);
    renderer.root.add(this.root);
    this.headless.onFrame((frame) => this.captureFrame(frame));
  }

  /** Begin drawing at `anchor`: the row below the echoed request (or the cursor at the end of it). */
  start(anchor: CursorPosition): void {
    if (this.state !== 'created') {
      return;
    }
    this.state = 'running';
    this.started = true;
    this.startedAt = this.now();
    this.region.start(anchor);
    if (this.options.mouse) {
      this.setMouse(true);
    }
    this.spinnerTimer = this.timers.setInterval(() => this.spin(), SPINNER_INTERVAL_MS);
    this.schedule();
    const early = this.early;
    this.early = undefined;
    if (early === 'cancel') {
      this.stop();
    } else if (early === 'background') {
      this.background();
    }
    this.onStart?.();
  }

  /** Whether the view has begun drawing (and so draws its own end). */
  get hasStarted(): boolean {
    return this.started;
  }

  apply(event: ThreadEvent): void {
    if (this.state === 'done') {
      return;
    }
    this.model.apply(event);
    if (event.type === 'turn.ended') {
      this.timers.clearInterval(this.spinnerTimer);
      // Nothing opens or closes any more: the mouse is the terminal's again.
      this.setMouse(false);
    }
    this.schedule();
  }

  /** How edits are laid out, as set: `auto`, `unified` or `split`. */
  get diffLayout(): DiffLayoutSetting {
    return this.diffLayoutSetting;
  }

  /** The layout edits are drawn in now, at the terminal's width. */
  get effectiveDiffLayout(): DiffLayout {
    return resolveDiffLayout(this.diffLayoutSetting, this.host.size.cols);
  }

  /**
   * Lay edits out another way from now on. What is still on screen (the live
   * region) is drawn again in the new layout; rows already in scrollback stay
   * as they were drawn.
   */
  setDiffLayout(layout: DiffLayoutSetting): void {
    if (layout === this.diffLayoutSetting) {
      return;
    }
    this.diffLayoutSetting = layout;
    for (const view of this.views.values()) {
      if (view.kind === 'text') {
        view.syncedVersion = -1;
      }
    }
    this.schedule();
  }

  /** Switch to the other layout than the one edits are drawn in now; returns it. */
  toggleDiffLayout(): DiffLayout {
    const next = this.effectiveDiffLayout === 'split' ? 'unified' : 'split';
    this.setDiffLayout(next);
    return next;
  }

  /** The agent turned out to be another than the view was made for (it was not known yet). */
  setAgentName(name: string): void {
    this.agentName = oneLine(name) || UNKNOWN_AGENT;
    this.schedule();
  }

  /**
   * Keys typed while the turn runs. Returns whether the view used them; the
   * caller passes on whatever it did not use (to the shell, after the turn).
   *
   * - Ctrl-C typed anywhere in a read stops the turn, prompt open or not (a
   *   0x03 inside a bracketed paste is pasted text, not a keystroke).
   * - Pasted text (bracketed paste, followed across reads) is never a key:
   *   it is handed back, so a paste meant for the shell is not lost.
   * - Only a read that is exactly one key is a keystroke for the view. A
   *   burst (typed ahead, or bunched up over a slow link) is handed back, so
   *   "git status⏎" typed ahead cannot answer a prompt.
   * - While a prompt is open, a single key belongs to it, and is ignored for
   *   its first moments on screen.
   */
  handleInput(data: string): boolean {
    if (this.state === 'created') {
      return this.handleEarlyInput(data);
    }
    if (this.state !== 'running' || this.model.ended) {
      return false;
    }
    if (this.pendingEscape) {
      this.timers.clearTimeout(this.pendingEscape);
      this.pendingEscape = undefined;
      data = `\u001b${data}`;
    }
    const filtered = this.pastes.filter(data);
    const { pasted } = filtered;
    let { text } = filtered;
    // A Ctrl-C typed outside a paste (a 0x03 inside one is pasted text, not a keystroke).
    if (text.includes('\u0003')) {
      this.stop();
      return true;
    }
    if (pasted) {
      return false;
    }
    // Mouse reports are never keys, nor text for the shell: each is taken out, a click acted on.
    const mouse = this.takeMouse(text);
    if (mouse.used && mouse.rest === '') {
      return true;
    }
    text = mouse.rest;
    if (text === '\u001b') {
      // Maybe the start of an escape sequence split across reads: wait for the rest.
      this.pendingEscape = this.timers.setTimeout(() => {
        this.pendingEscape = undefined;
        this.handleKey({ name: 'escape' });
      }, ESCAPE_WAIT_MS);
      return true;
    }
    const keys = parseKeys(text);
    if (keys.length !== 1) {
      return false;
    }
    return this.handleKey(keys[0]!);
  }

  /** Before the first frame: Ctrl-C (stop) and a lone Esc (background) wait for it; everything else is not the view's. */
  private handleEarlyInput(data: string): boolean {
    const { text, pasted } = this.pastes.filter(data);
    if (text.includes('\u0003')) {
      this.early = 'cancel';
      return true;
    }
    if (!pasted && text === '\u001b') {
      this.early ??= 'background';
      return true;
    }
    return false;
  }

  private handleKey(key: Key): boolean {
    if (this.state !== 'running' || this.model.ended) {
      return false;
    }
    if (key.name === 'ctrl-c') {
      this.stop();
      return true;
    }
    const request = this.model.permissions[0];
    if (request) {
      // Not on screen yet, or only just: the key was meant for something else.
      if (this.promptState === 'ready') {
        this.handlePermissionKey(request, key);
      }
      return true;
    }
    if (key.name === 'escape') {
      // A focus goes first; the next Esc backgrounds the turn.
      if (this.folding.clearFocus()) {
        this.schedule();
      } else {
        this.background();
      }
      return true;
    }
    if (key.name === 'tab' && this.editOnScreen()) {
      this.toggleDiffLayout();
      return true;
    }
    return this.handleFoldKey(key);
  }

  /** ↑↓ move the focus over what can be opened; ⏎ opens or closes it, → opens, ← closes. */
  private handleFoldKey(key: Key): boolean {
    const items = this.foldables();
    if ((key.name === 'enter' || key.name === 'right') && !this.focusOpens()) {
      // A step with nothing more to show: there is nothing to open.
      return true;
    }
    let used: boolean;
    switch (key.name) {
      case 'up':
        used = this.folding.move(items, -1);
        break;
      case 'down':
        used = this.folding.move(items, 1);
        break;
      case 'enter':
        used = this.folding.toggle(items);
        break;
      case 'right':
        used = this.folding.unfold(items);
        break;
      case 'left':
        used = this.folding.fold(items);
        break;
      default:
        return false;
    }
    if (used) {
      this.schedule();
    }
    // Nothing to move over or act on: the key is not the view's (it goes to the shell after the turn).
    return used;
  }

  /** Whether what is focused has something to show: always, but for a bundle's step with no details. */
  private focusOpens(): boolean {
    const focus = this.folding.focus;
    if (focus?.step === undefined) {
      return true;
    }
    const item = this.model.items().find((candidate) => candidate.key === focus.key);
    const step = item?.kind === 'tools' ? item.steps[focus.step] : undefined;
    return step !== undefined && (this.folding.openStep(focus.key) === focus.step || hasDetails(step));
  }

  /** What can be opened and closed in the live region, top to bottom, as last drawn. */
  private foldables(): FoldableItem[] {
    return this.model.items().flatMap((item) => {
      const fold = this.views.get(item.key)?.fold;
      return fold ? [fold] : [];
    });
  }

  /** Whether `item` shows open: the user's choice, else its default. */
  private isOpen(item: Item, final: boolean): boolean {
    return this.folding.isOpen({ key: item.key, openByDefault: openByDefault(item, final), steps: [] });
  }

  /** An edit's diff is in the live region, where switching the diff layout redraws it. */
  private editOnScreen(): boolean {
    const isEdit = (step: StepBlock | undefined): boolean =>
      step?.kind === 'tool' && step.tool.content.some((content) => content.type === 'diff' && content.oldText !== null);
    return this.model.items().some((item) => {
      if (item.kind !== 'tools' || !this.isOpen(item, isItemFinal(item))) {
        return false;
      }
      // A tool on its own shows its diff while open; a bundle only that of the step opened.
      if (isLoneTool(item)) {
        return isEdit(item.tools[0]);
      }
      const step = this.folding.openStep(item.key);
      return step !== undefined && isEdit(item.steps[step]);
    });
  }

  /** Take the mouse reports out of `text`, acting on clicks; `used` when there were any. */
  private takeMouse(text: string): { readonly used: boolean; readonly rest: string } {
    const tail = this.mouseTail;
    if (tail === '' && !text.includes('\u001b[<')) {
      return { used: false, rest: text };
    }
    this.timers.clearTimeout(this.mouseTailTimer);
    this.mouseTail = '';
    const { reports, rest, tail: cut } = takeMouseReports(tail + text);
    if (cut) {
      // The rest of a report split across reads comes moments later; one that never does is dropped.
      this.mouseTail = cut;
      this.mouseTailTimer = this.timers.setTimeout(() => {
        this.mouseTail = '';
      }, ESCAPE_WAIT_MS);
    }
    for (const report of reports) {
      if (isLeftPress(report)) {
        this.click(report.row);
      }
    }
    return { used: reports.length > 0 || cut !== '' || tail !== '', rest };
  }

  /** A click on screen row `row`: on a row that opens and closes, it toggles that. */
  private click(row: number): void {
    const index = this.region.liveRowAt(row);
    const target = index === undefined ? undefined : this.rowTargets[index];
    if (target && this.folding.toggle(this.foldables(), target)) {
      this.schedule();
    }
  }

  private setMouse(on: boolean): void {
    if (this.mouseOn === on) {
      return;
    }
    this.mouseOn = on;
    if (this.host.setMouseReporting) {
      this.host.setMouseReporting(on);
    } else {
      this.host.write(on ? MOUSE_ON : MOUSE_OFF);
    }
  }

  /**
   * `ready` when a permission prompt is on screen and past its arming delay,
   * so a key would answer it; `arming` while it is not drawn yet or only
   * just; `none` with no prompt open.
   */
  get promptState(): 'none' | 'arming' | 'ready' {
    const request = this.model.permissions[0];
    if (!request) {
      return 'none';
    }
    return this.shownRequestId === request.requestId && this.now() - this.promptShownAt >= PROMPT_ARM_MS ? 'ready' : 'arming';
  }

  onAction(listener: (action: AgentAction) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Commit what is left, erase the live region and leave the cursor on a
   * fresh line below everything, ready for the shell prompt.
   */
  async finish(): Promise<void> {
    if (this.state === 'created') {
      // The turn can end before the view knows where to draw (the terminal
      // has not said where the cursor is yet): wait for that, or a turn that
      // ends quickly would show nothing at all.
      await Promise.race([
        new Promise<void>((resolve) => (this.onStart = resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, FINISH_TIMEOUT_MS).unref()),
      ]);
      this.onStart = undefined;
      if ((this.state as State) === 'created') {
        // Never drawn: nothing to commit, but the renderer still goes.
        this.destroy();
        return;
      }
    }
    if (this.state !== 'running') {
      return;
    }
    if (this.awaitingRelayout()) {
      // A resize nobody relaid out for: do it now, or the last output would never be painted.
      await this.relayout();
      // destroy() (or another finish()) may have run while the terminal answered.
      if ((this.state as State) !== 'running') {
        return;
      }
    }
    this.state = 'finishing';
    this.timers.clearInterval(this.spinnerTimer);
    if (!this.model.ended) {
      // No turn.ended (the connection dropped, say): what is on screen goes to scrollback as it stands.
      this.model.settle();
      this.schedule();
    }
    await Promise.race([
      this.whenIdle(),
      new Promise<void>((resolve) => setTimeout(resolve, FINISH_TIMEOUT_MS).unref()),
    ]);
    // destroy() during the wait has already given the terminal back.
    if ((this.state as State) !== 'finishing') {
      return;
    }
    this.close();
  }

  /**
   * Repaint at the new size after the terminal was resized. Call once the
   * size has settled. It clears the rows the live region certainly owns and
   * draws them again at the new width; it asks the terminal nothing, so it
   * never waits on it (see LiveRegion.relayout).
   */
  async relayout(): Promise<void> {
    if (this.state !== 'running' && this.state !== 'finishing') {
      return;
    }
    this.cancelAutoRelayout();
    this.region.relayout();
    this.whereUnanswered = false;
    this.laidOutSize = { ...this.host.size };
    this.headless.resize({ width: this.host.size.cols, height: this.bufferRows });
    this.schedule();
  }

  /** Stop at once and free the renderer, without committing anything more. */
  destroy(): void {
    if (this.state === 'running' || this.state === 'finishing') {
      // Torn down mid-turn (an error, the shell exiting): what is final stays, in scrollback; no
      // live rows, hidden cursor or mouse reporting left behind.
      try {
        if (this.awaitingRelayout()) {
          this.region.relayout();
        }
        const final = this.finalLiveRows();
        if (final.length > 0) {
          this.region.update(final, []);
        }
      } catch {
        // The output is gone (the shell exiting): nothing more can be shown, but what follows must run.
      }
      try {
        this.region.finish();
      } catch {
        // As above.
      }
    }
    this.setMouse(false);
    this.cancelAutoRelayout();
    this.state = 'done';
    this.timers.clearTimeout(this.pendingEscape);
    this.timers.clearTimeout(this.mouseTailTimer);
    clearTimeout(this.frameTimer);
    this.timers.clearInterval(this.spinnerTimer);
    this.releaseIdleWaiters();
    this.releaseRenderer();
  }

  /** Rows in the live region now: what a resize can disturb. */
  get liveRowCount(): number {
    return this.region.liveRowCount;
  }

  /** Rendering costs so far, for measurements. */
  /** `averageFrameMs` counts OpenTUI's layout and drawing as well as Shelly's commit and paint. */
  get renderStats(): { readonly frames: number; readonly averageFrameMs: number; readonly firstPaintMs: number } {
    return {
      frames: this.stats.frames,
      averageFrameMs: this.stats.frames ? this.stats.renderMs / this.stats.frames : 0,
      firstPaintMs: this.stats.firstPaintMs,
    };
  }

  private spin(): void {
    if (this.awaitingRelayout()) {
      this.armAutoRelayout();
      return;
    }
    // A prompt waits on a person: redraw for the elapsed time once a second, not every spinner frame.
    if (this.model.permissions.length > 0 && this.now() - this.lastSpinnerFrameAt < WAITING_REDRAW_MS) {
      return;
    }
    this.lastSpinnerFrameAt = this.now();
    this.schedule();
  }

  private baseBufferRows(): number {
    return Math.max(48, this.host.size.rows * 2);
  }

  /**
   * A resize that relayout() was never called for would freeze the view:
   * once the new size has held for AUTO_RELAYOUT_MS, relay out anyway.
   */
  private armAutoRelayout(): void {
    const { cols, rows } = this.host.size;
    if (this.autoRelayout && this.autoRelayout.cols === cols && this.autoRelayout.rows === rows) {
      return;
    }
    this.cancelAutoRelayout();
    this.autoRelayout = {
      cols,
      rows,
      timer: this.timers.setTimeout(() => {
        this.autoRelayout = undefined;
        if (!this.awaitingRelayout()) {
          return;
        }
        const size = this.host.size;
        if (size.cols !== cols || size.rows !== rows) {
          this.armAutoRelayout();
          return;
        }
        void this.relayout();
      }, AUTO_RELAYOUT_MS),
    };
  }

  private cancelAutoRelayout(): void {
    if (this.autoRelayout) {
      this.timers.clearTimeout(this.autoRelayout.timer);
      this.autoRelayout = undefined;
    }
  }

  /** The terminal was resized and relayout() has not run yet: painting now would land on reflowed scrollback. */
  private awaitingRelayout(): boolean {
    const { cols, rows } = this.host.size;
    return cols !== this.laidOutSize.cols || rows !== this.laidOutSize.rows;
  }

  // ─── Input ────────────────────────────────────────────────────────────────

  private handlePermissionKey(request: PermissionRequest, key: Key): void {
    const count = request.options.length;
    const move = (step: number): void => {
      if (count > 0) {
        this.selectedOption = (this.selectedOption + step + count) % count;
        this.schedule();
      }
    };
    switch (key.name) {
      case 'left':
      case 'up':
      case 'shift-tab':
        move(-1);
        return;
      case 'right':
      case 'down':
      case 'tab':
        move(1);
        return;
      case 'enter':
        this.answer(request, request.options[this.selectedOption]?.optionId ?? null);
        return;
      case 'escape':
        this.answer(request, firstOption(request, 'reject')?.optionId ?? null);
        return;
      case 'char': {
        const char = key.char.toLowerCase();
        if (/^[1-9]$/.test(char)) {
          const option = request.options[Number(char) - 1];
          if (option) {
            this.answer(request, option.optionId);
          }
        } else if (char === 'y') {
          const option = firstOption(request, 'allow');
          if (option) {
            this.answer(request, option.optionId);
          }
        } else if (char === 'n') {
          this.answer(request, firstOption(request, 'reject')?.optionId ?? null);
        }
        return;
      }
      default:
        return;
    }
  }

  private answer(request: PermissionRequest, optionId: string | null): void {
    this.model.answer(request.requestId, optionId);
    this.emit({ type: 'answer', requestId: request.requestId, optionId });
    this.schedule();
  }

  private stop(): void {
    this.model.stopping = true;
    this.emit({ type: 'cancel' });
    this.schedule();
  }

  /** Hand the terminal back while the agent keeps working. */
  private background(): void {
    this.emit({ type: 'background' });
    this.state = 'finishing';
    this.timers.clearInterval(this.spinnerTimer);
    clearTimeout(this.frameTimer);
    const row = lineToPaintRow(formatBackgrounded(this.formatContext()));
    // What is final goes to scrollback as it is drawn, open or closed; the rest is the agent's to finish out of sight.
    this.region.update([...this.finalLiveRows(), row], []);
    this.close();
  }

  /** The live rows last painted that are final (the front of them), without the focus mark. */
  private finalLiveRows(): readonly PaintRow[] {
    return this.lastLive.rows.slice(0, this.lastLive.final);
  }

  private emit(action: AgentAction): void {
    for (const listener of this.listeners) {
      listener(action);
    }
  }

  // ─── Frames ───────────────────────────────────────────────────────────────

  private schedule(): void {
    if (this.state === 'created' || this.state === 'done') {
      return;
    }
    if (this.awaitingFrame) {
      this.dirty = true;
      return;
    }
    if (this.frameTimer) {
      return;
    }
    const wait = Math.max(0, FRAME_MS - (this.now() - this.lastTickAt));
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      this.tick();
    }, wait);
  }

  private tick(): void {
    if (this.state === 'created' || this.state === 'done') {
      return;
    }
    if (this.awaitingFrame || this.awaitingRelayout()) {
      if (this.awaitingRelayout()) {
        this.armAutoRelayout();
      }
      this.dirty = true;
      return;
    }
    this.lastTickAt = this.now();
    this.tickStartedAt = performance.now();
    this.dirty = false;
    this.sync();
    this.awaitingFrame = true;
    this.headless.requestRender();
  }

  /** Bring the OpenTUI tree up to date with the model. */
  private sync(): void {
    const context = this.formatContext();
    const liveKeys = new Set<string>();

    this.model.items().forEach((item, position) => {
      liveKeys.add(item.key);
      let view = this.views.get(item.key);
      if (!view) {
        view = this.createView(item);
        this.views.set(item.key, view);
      }
      // Blocks can be inserted mid-list (a plan before the closing message); keep the tree in order.
      if (this.blocksBox.getChildren()[position] !== view.root) {
        this.blocksBox.add(view.root, position);
      }
      this.updateView(view, item, this.model.gapBefore(item), context);
    });

    for (const [key, view] of this.views) {
      if (!liveKeys.has(key)) {
        this.destroyView(key, view);
      }
    }
    this.folding.validate(this.foldables());

    this.extras.content = toStyledText(this.extraLines(context), this.colorDepth);
  }

  private createView(item: Item): BlockView {
    const renderer = this.headless.renderer;
    const base = {
      key: item.key, syncedFinal: false, syncedVersion: -1, syncedBlocks: 0, syncedWidth: -1, syncedSpinner: '', syncedFold: '', fold: undefined, stepRows: [],
    };
    if (item.kind === 'block' && item.block.kind === 'message') {
      const message = new MessageView(renderer, this.style, { codeMarks: this.colorDepth === 'none', colorDepth: this.colorDepth });
      return { ...base, kind: 'message', root: message.root, message };
    }
    const root = new BoxRenderable(renderer, { flexDirection: 'column', width: '100%', flexShrink: 0 });
    const text = new TextRenderable(renderer, { content: '', wrapMode: 'none', width: '100%', flexShrink: 0 });
    root.add(text);
    return { ...base, kind: 'text', root, text };
  }

  private updateView(view: BlockView, item: Item, gap: boolean, context: FormatContext): void {
    const version = itemVersion(item);
    const final = isItemFinal(item);
    if (view.kind === 'message' && item.kind === 'block' && item.block.kind === 'message') {
      view.message.gapBefore = gap;
      if (view.syncedVersion !== version) {
        view.message.update(item.block.text, item.block.final);
      }
    } else if (view.kind === 'text') {
      view.root.marginTop = gap ? 1 : 0;
      // A running step's spinner and time move on every frame; so does a running bundle's time, and a live thought.
      const animated = item.kind === 'tools'
        ? (isLoneTool(item)
          ? item.tools[0]!.tool.status === 'in_progress' && !item.tools[0]!.stopped
          : !final && item.steps.some((step) => (step.kind === 'tool' ? isRunning(step) : !step.final)))
        : item.block.kind === 'thought' && !item.block.final;
      const spinnerChanged = animated && view.syncedSpinner !== context.spinner;
      const fold = this.foldKey(item, final);
      if (view.syncedVersion !== version || view.syncedFinal !== final || view.syncedWidth !== context.width || spinnerChanged || view.syncedFold !== fold) {
        const drawn = this.itemLines(item, final, context);
        view.text.content = toStyledText(drawn.lines, this.colorDepth);
        view.fold = drawn.fold;
        view.stepRows = drawn.stepRows;
      }
      view.syncedFold = fold;
    }
    view.syncedFinal = final;
    view.syncedVersion = version;
    view.syncedBlocks = item.end - item.start;
    view.syncedWidth = context.width;
    view.syncedSpinner = context.spinner;
  }

  private destroyView(key: string, view: BlockView): void {
    this.views.delete(key);
    if (view.kind === 'message') {
      view.message.destroy();
    } else {
      view.root.destroyRecursively();
    }
  }

  private captureFrame(frame: PaintFrame): void {
    if (!this.awaitingFrame) {
      // OpenTUI drew on its own; nothing changed that was not painted already.
      return;
    }
    const top = this.root.y;
    const blocks = this.model.items().flatMap((item) => {
      const view = this.views.get(item.key);
      if (!view) {
        return [];
      }
      return [{
        key: item.key,
        top: view.root.y - top,
        bottom: view.root.y + view.root.height - top,
        final: view.syncedFinal,
        count: view.syncedBlocks,
        split: view.kind === 'message' && !view.syncedFinal ? messageSplit(view.message, frame.rows, view.message.markdown.y - top) : undefined,
        fold: view.fold,
        stepRows: view.stepRows,
      }];
    });
    const width = frame.rows[0]?.reduce((sum, span) => sum + span.width, 0) ?? 0;
    const snapshot: FrameSnapshot = { rows: frame.rows, width, height: this.root.height, blocks };
    // Let OpenTUI finish its frame before the tree changes.
    queueMicrotask(() => {
      this.processFrame(snapshot);
      // From the tick to here: syncing the tree, OpenTUI's layout and drawing, then commit and paint.
      this.stats.renderMs += performance.now() - this.tickStartedAt;
    });
  }

  private processFrame(snapshot: FrameSnapshot): void {
    this.awaitingFrame = false;
    if (this.state === 'done' || this.state === 'created') {
      return;
    }
    if (this.awaitingRelayout()) {
      this.armAutoRelayout();
      this.dirty = true;
      return;
    }
    const { cols } = this.host.size;
    if (this.widthRedraws.cols !== cols) {
      this.widthRedraws = { cols, count: 0 };
    }
    if (redrawForWidth(snapshot.width, cols, this.widthRedraws.count)) {
      // Drawn at the old width (see redrawForWidth): draw it again at the terminal's.
      this.widthRedraws.count++;
      this.headless.resize({ width: cols, height: this.bufferRows });
      this.dirty = true;
      this.afterFrame();
      return;
    }
    if (snapshot.height > snapshot.rows.length) {
      // The live content outgrew the buffer: grow it and draw again.
      this.bufferRows = snapshot.height + this.host.size.rows;
      this.headless.resize({ width: this.host.size.cols, height: this.bufferRows });
      this.dirty = true;
      this.afterFrame();
      return;
    }

    // What goes to scrollback, by what this frame drew (see planCommit).
    const pieces = snapshot.blocks.map((block) => ({ ...block, foldable: block.fold !== undefined }));
    const flush = this.model.settled || this.state === 'finishing';
    const plan = planCommit(pieces, snapshot.height, this.region.maxLiveRows, flush);
    const commitEnd = plan.end;
    const split = plan.split && { key: snapshot.blocks[plan.pieces]!.key, split: plan.split };
    const live = snapshot.blocks.slice(plan.pieces);
    if (plan.pieces > 0) {
      // A focus on what went moves to the first item still live.
      this.folding.committed(new Set(snapshot.blocks.slice(0, plan.pieces).map((block) => block.key)), live.flatMap((block) => (block.fold ? [block.fold] : [])));
    }

    const rows = snapshot.rows.slice(commitEnd, snapshot.height);
    // What Esc would commit now: the final pieces at the front, as drawn.
    const all = planCommit(pieces, snapshot.height, this.region.maxLiveRows, true);
    this.lastLive = { rows, final: Math.max(0, all.end - commitEnd) };

    // The rows that open and close something, and the focused one marked, before the tail is cut to fit.
    const targets: Array<FoldTarget | undefined> = rows.map(() => undefined);
    const marked = [...rows];
    const focus = this.folding.focus;
    for (const block of live) {
      if (!block.fold) {
        continue;
      }
      const at = (row: number): number => block.top - commitEnd + row;
      const headRow = at(0);
      if (headRow >= 0 && headRow < rows.length) {
        targets[headRow] = { key: block.key };
      }
      block.stepRows.forEach((row, step) => {
        if (row >= 0 && at(row) < rows.length) {
          targets[at(row)] = { key: block.key, step };
        }
      });
      if (focus?.key === block.key) {
        const row = focus.step === undefined ? headRow : block.stepRows[focus.step] ?? -1;
        const index = focus.step === undefined ? row : row < 0 ? -1 : at(row);
        if (index >= 0 && index < marked.length) {
          marked[index] = markFocusedRow(marked[index]!, this.colorDepth);
        }
      }
    }
    const clipped = this.clip(marked);
    const cut = marked.length - clipped.length;
    // Clipped: the note row on top stands for the rows cut; the rest keep their targets.
    this.rowTargets = cut === 0 ? targets : [undefined, ...targets.slice(cut + 1)];

    this.region.update(snapshot.rows.slice(0, commitEnd), clipped);
    this.stats.frames++;
    this.placeRegion();
    this.afterCommit(snapshot, commitEnd, plan.blocks, split);
  }

  /**
   * With mouse reporting on, where the live region is on screen must be
   * known to tell which row a click is on: after a resize it is not, and
   * the terminal is asked where the cursor is.
   */
  private placeRegion(): void {
    if (!this.mouseOn || this.askingWhere || this.whereUnanswered || this.region.positionKnown || !this.host.queryCursorPosition) {
      return;
    }
    this.askingWhere = true;
    const moves = this.region.moveCount;
    this.host.queryCursorPosition().then(
      (cursor) => {
        this.askingWhere = false;
        this.region.setParkedRow(cursor.row, moves);
        if (!this.region.positionKnown) {
          // It moved meanwhile: ask again after the next frame.
          this.schedule();
        }
      },
      () => {
        this.askingWhere = false;
        this.whereUnanswered = true;
      },
    );
  }

  /** After the rows of the stable prefix went to scrollback: their block views go, and the rest draws again. */
  private afterCommit(snapshot: FrameSnapshot, commitEnd: number, committedBlocks: number, split: { key: string; split: StableSplit } | undefined): void {
    if (this.stats.firstPaintMs < 0) {
      this.stats.firstPaintMs = this.now() - this.startedAt;
    }

    if (committedBlocks > 0) {
      const end = this.model.committed + committedBlocks;
      for (const block of this.model.blocks.slice(this.model.committed, end)) {
        const view = this.views.get(block.key);
        if (view) {
          this.destroyView(block.key, view);
        }
      }
      this.model.markCommitted(end);
      this.dirty = true;
      this.shrinkBuffer(snapshot.height - commitEnd);
    }
    if (split) {
      const view = this.views.get(split.key);
      if (view?.kind === 'message') {
        view.message.cut(split.split.byteOffset);
        this.dirty = true;
      }
    }
    this.afterFrame();
  }

  /** After a tall block went to scrollback, draw into a small buffer again: every frame draws the whole buffer. */
  private shrinkBuffer(liveRows: number): void {
    const target = Math.max(this.baseBufferRows(), liveRows + this.host.size.rows);
    if (this.bufferRows > target * 2) {
      this.bufferRows = target;
      this.headless.resize({ width: this.host.size.cols, height: this.bufferRows });
    }
  }

  private afterFrame(): void {
    if (this.dirty) {
      this.schedule();
      return;
    }
    if (this.isIdle()) {
      this.releaseIdleWaiters();
    }
  }

  /** The live rows, cut to the tail that fits, with a note saying how much is above. */
  private clip(rows: readonly PaintRow[]): readonly PaintRow[] {
    const max = this.region.maxLiveRows;
    if (rows.length <= max) {
      return rows;
    }
    const kept = rows.slice(rows.length - (max - 1));
    const hidden = rows.length - kept.length;
    const note = lineToPaintRow(fitLine([seg(`  ⋮ ${hidden} more line${hidden === 1 ? '' : 's'} above, in scrollback when done`, 'muted')], this.host.size.cols));
    return [note, ...kept];
  }

  private isIdle(): boolean {
    // While the turn runs, finished pieces may stay live (see planCommit); once it is over, all of them go.
    const flush = this.model.settled || this.state === 'finishing';
    return !this.awaitingFrame && !this.dirty && !this.frameTimer
      && (!flush || this.model.stablePrefixEnd === this.model.committed)
      && this.model.items().every((item) => {
        const view = this.views.get(item.key);
        return view?.syncedVersion === itemVersion(item) && view.syncedFinal === isItemFinal(item);
      });
  }

  private whenIdle(): Promise<void> {
    if (this.isIdle() && this.model.committed === this.model.blocks.length) {
      return Promise.resolve();
    }
    this.schedule();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private releaseIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private close(): void {
    this.setMouse(false);
    this.region.finish();
    this.state = 'done';
    this.timers.clearTimeout(this.mouseTailTimer);
    clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    this.timers.clearInterval(this.spinnerTimer);
    this.releaseIdleWaiters();
    this.releaseRenderer();
  }

  /** A finished view keeps nothing: its block views and its OpenTUI renderer go. */
  private releaseRenderer(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    for (const [key, view] of this.views) {
      this.destroyView(key, view);
    }
    this.headless.destroy();
  }

  // ─── Formatting ───────────────────────────────────────────────────────────

  private formatContext(): FormatContext {
    return {
      cwd: this.options.cwd,
      home: this.options.home,
      width: this.host.size.cols,
      agentName: this.agentName,
      spinner: spinnerFrame(this.now()),
      diffLayout: this.diffLayoutSetting,
    };
  }

  /** How `item` is open or closed now, as a key that changes when its rows would. */
  private foldKey(item: Item, final: boolean): string {
    const open = this.isOpen(item, final);
    return item.kind === 'tools' && !isLoneTool(item) && open ? `open:${this.folding.openStep(item.key) ?? ''}` : String(open);
  }

  /**
   * A piece's rows, open or closed as the user left it: a tool on its own
   * as a step, with its details while it runs and as a row once done; a
   * bundle unfolded while it runs and folded once it is done; a finished
   * thought as one row, or opened, all of its text. Also what can be opened
   * and closed about it, and a bundle's rows of its steps.
   */
  private itemLines(item: Item, final: boolean, context: FormatContext): { readonly lines: Line[]; readonly fold: FoldableItem | undefined; readonly stepRows: readonly number[] } {
    const open = this.isOpen(item, final);
    const foldable = (steps: readonly number[] = []): FoldableItem => ({ key: item.key, openByDefault: openByDefault(item, final), steps });
    if (item.kind === 'block') {
      const { block } = item;
      switch (block.kind) {
        case 'line':
          return { lines: lineBlockLines(block, context), fold: undefined, stepRows: [] };
        case 'thought':
          if (!block.final) {
            return { lines: formatLiveThought(block.text, context.width, Math.floor(this.now() / SPINNER_INTERVAL_MS), this.colorDepth, block), fold: undefined, stepRows: [] };
          }
          return {
            lines: open ? formatOpenThought(block.text, block.durationMs, context.width, block) : [formatThoughtRow(block.text, block.durationMs, context.width)],
            fold: foldable(),
            stepRows: [],
          };
        case 'message':
          return { lines: [], fold: undefined, stepRows: [] };
      }
    }
    const now = this.now();
    const stepContext = { ...context, now, tick: Math.floor(now / SPINNER_INTERVAL_MS), colorDepth: this.colorDepth };
    if (isLoneTool(item)) {
      const step = item.tools[0]!;
      const lines = formatStep(step, stepContext);
      // Only a step with details (output, a diff, an error) opens and closes; closed, a failed one keeps its error.
      return lines.length > 1
        ? { lines: open ? lines : foldedStep(step, stepContext), fold: foldable(), stepRows: [] }
        : { lines, fold: undefined, stepRows: [] };
    }
    const bundle = new Bundle(item.steps, !final);
    const fold = foldable(bundle.shownSteps);
    if (!open) {
      return { lines: bundle.folded(stepContext), fold, stepRows: [] };
    }
    const { lines, stepRows } = bundle.unfoldedLayout(stepContext, this.folding.openStep(item.key));
    return { lines, fold, stepRows };
  }

  /**
   * The status line's keys while the turn runs, the most important first to
   * stay: ^c, esc, then what the focus would do, the diff layout, and the
   * arrows.
   */
  private runningHints(): Array<{ readonly text: string; readonly short?: string; readonly priority: number }> {
    const items = this.foldables();
    const focused = this.folding.focus !== undefined;
    return [
      ...(items.length > 0 ? [{ text: '↑↓ select', short: '↑↓', priority: 5 }] : []),
      ...(focused && this.focusOpens() ? [{ text: this.folding.focusedOpen(items) ? '⏎ close' : '⏎ open', short: '⏎', priority: 3 }] : []),
      ...(this.editOnScreen()
        ? [{ text: `tab ${this.effectiveDiffLayout === 'split' ? 'unified' : 'split'}`, short: 'tab', priority: 4 }]
        : []),
      focused ? { text: 'esc deselect', short: 'esc', priority: 2 } : { text: 'esc background', short: 'esc bg', priority: 2 },
      { text: '^c stop', short: '^c', priority: 1 },
    ];
  }

  /** The live rows under the blocks: plan, permission prompt and status. */
  private extraLines(context: FormatContext): Line[] {
    const lines: Line[] = [];
    const hasContentAbove = (): boolean => lines.length > 0 || this.model.blocks.length > this.model.committed || this.model.committed > 0;
    const gap = (): void => {
      if (hasContentAbove()) {
        lines.push([]);
      }
    };

    const { plan, ended } = this.model;
    if (plan && plan.length > 0 && !ended) {
      gap();
      lines.push(...formatPlan(plan, context.width));
    }

    const request = this.model.permissions[0];
    if (request?.requestId !== this.shownRequestId) {
      this.shownRequestId = request?.requestId;
      this.promptShownAt = this.now();
      this.selectedOption = 0;
    }
    if (request && !ended) {
      gap();
      lines.push(...formatPermission({ title: request.title, options: request.options, selected: this.selectedOption }, context));
    }

    if (!ended && this.state !== 'finishing') {
      lines.push([]);
      const phase = this.model.phase;
      const startedAt = this.model.startedAt ?? this.startedAt;
      lines.push(formatStatus({
        phase: phaseText(phase, this.agentName, context),
        elapsedMs: this.now() - Math.min(startedAt, this.now()),
        hints: phase.type === 'waiting'
          ? [
            { text: '←→ select', priority: 3 },
            { text: 'enter confirm', short: 'enter', priority: 1 },
            { text: 'y/n', priority: 4 },
            { text: 'esc reject', short: 'esc', priority: 2 },
          ]
          : phase.type === 'stopping'
            ? []
            : this.runningHints(),
      }, context));
    }
    return lines;
  }
}

/**
 * Whether a step has details to show under it: a tool call's as formatTool
 * draws them (a diff, a command's output, an error), a finished thought's text.
 */
const hasDetails = (step: StepBlock): boolean => {
  if (step.kind === 'thought') {
    return step.final;
  }
  const { tool } = step;
  if (tool.content.some((content) => content.type === 'diff')) {
    return true;
  }
  if (tool.kind === 'execute' && tool.content.some((content) => content.type === 'text' && content.text.trim() !== '')) {
    return true;
  }
  const rejected = step.permission === null || (step.permission?.startsWith('reject') ?? false);
  return tool.status === 'failed' && !rejected;
};

/**
 * How a piece shows when the user has not opened or closed it: a bundle
 * and a lone step open while they run (or another step may join them),
 * closed once done; a thought closed.
 */
const openByDefault = (item: Item, final: boolean): boolean =>
  item.kind === 'tools' ? !final : false;

/** A run of one tool call and nothing else: drawn as a step, not a bundle. */
const isLoneTool = (item: Item & { readonly kind: 'tools' }): boolean => item.steps.length === 1;

/** Changes whenever anything in the piece does: block versions only grow, and a run only gains blocks. */
const itemVersion = (item: Item): number =>
  item.kind === 'block' ? item.block.version : item.steps.reduce((sum, step) => sum + step.version + 1, 0);

const firstOption = (request: PermissionRequest, type: 'allow' | 'reject') =>
  request.options.find((option) => option.kind.startsWith(type));

const shiftSplit = (split: StableSplit | undefined, offset: number): StableSplit | undefined =>
  split && { row: split.row + offset, byteOffset: split.byteOffset };

/**
 * Where a streaming message can be cut, in frame rows: between rows of the
 * paragraph it is writing when that can be done with certainty (so the
 * live region keeps only that paragraph's last row), else before its first
 * block not finished yet. `offset` is the message's first row in the frame.
 */
const messageSplit = (message: MessageView, rows: readonly PaintRow[], offset: number): StableSplit | undefined => {
  const rowText = (row: number): string => (rows[offset + row] ?? []).map((span) => span.text).join('').trimEnd();
  return shiftSplit(message.lineSplit(rowText) ?? message.stableSplit(), offset);
};

const phaseText = (phase: Phase, agentName: string, context: FormatContext): string => {
  switch (phase.type) {
    case 'starting':
      return `Starting ${agentName}…`;
    case 'thinking':
    case 'ended':
      return 'Thinking';
    case 'writing':
      return 'Writing';
    case 'running':
      return `Running ${shortToolTitle(phase.tool, context, Math.max(12, Math.floor(context.width / 2) - 12))}`;
    case 'waiting':
      return 'Waiting for you';
    case 'stopping':
      return 'Stopping…';
  }
};

export const lineBlockLines = (block: LineBlock, context: FormatContext): Line[] => {
  const { content } = block;
  switch (content.type) {
    case 'notice':
      return formatNotice(content.level, content.text, context.width);
    case 'mode':
      return [formatModeChange(content.name, context.width)];
    case 'permission':
      return [formatPermissionOutcome(content.title, content.outcome, context)];
    case 'plan':
      return formatPlan(content.entries, context.width);
    case 'summary':
      return formatSummary(content.ended, { toolCount: content.toolCount, produced: content.produced, noticed: content.noticed }, context);
  }
};
