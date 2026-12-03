import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { FlowHost, OpenInput, ReleaseOptions } from './client/flow-host.js';
import type { Flows } from './client/flows.js';
import type { DaemonLink } from './client/daemon-link.js';
import { BUILTIN_COMMANDS, CommandRegistry } from './commands/slash-commands.js';
import { CommandLog } from './context/command-log.js';
import { describeEnvironment, type EnvironmentInfo } from './context/environment.js';
import { findPlaceholders, PlaceholderSession, type PlaceholderStep } from './input/placeholders.js';
import { TriggerDetector, type TriggerAction } from './input/trigger-detector.js';
import { configPathForDisplay, shellyHome } from './protocol/paths.js';
import { detectColorDepth, type ColorDepth } from './render/sgr.js';
import { drawBelowLine, eraseBelowLine, type BelowLineNotice } from './shell/below-line.js';
import { LineEditor, type CapturedLine, type CaptureResult } from './shell/line-editor.js';
import { prepareShellIntegration } from './shell/shell-integration.js';
import { ShellMarkerParser, type ShellOutputSegment } from './shell/shell-markers.js';
import { ShellSession, type ShellSessionOptions } from './shell/shell-session.js';
import type { CursorPosition } from './terminal/cursor-report.js';
import type { HostTerminal, TerminalSize } from './terminal/host-terminal.js';
import { TerminalReplies } from './terminal/terminal-replies.js';
import type { InlineOverlay } from './ui/inline-overlay.js';

/** Typed at an empty prompt, these hand the input line to Shelly. */
export const DEFAULT_TRIGGERS = ['::', '__'] as const;

/**
 * Pressed at the prompt, takes the half-typed command to Shelly for a
 * rewrite: Ctrl+] as terminals send it plainly, under the kitty keyboard
 * protocol, and under xterm's modifyOtherKeys (fish turns both on).
 */
export const DEFAULT_REWRITE_HOTKEYS = ['\u001d', '\u001b[93;5u', '\u001b[27;5;93~'] as const;

/** Shown below the line when the rewrite hotkey could not take it. */
const LINE_UNREADABLE = "Shelly couldn't read the line you were typing; it is left as it was.";
/** Shown below the line when the rewrite hotkey is pressed in a shell that can never hand its line over (bash 3.2). */
const LINE_NOT_READABLE_HERE = 'Ctrl+] needs bash 4+ (brew install bash); __ on an empty line opens fast mode.';
/** How long that notice waits for a busy shell to be back at its prompt; after that, a bell. */
const NOTICE_WAIT_MS = 5000;
const NOTICE_POLL_MS = 100;
/** bash 3.2: how many times to ask where the line ends while the shell's output keeps coming, and how long to wait between. */
const FIND_END_ATTEMPTS = 3;
const FIND_END_RETRY_MS = 50;

/** How long a possible trigger's first character is held back before it goes to the shell. */
const TRIGGER_HOLD_MS = 400;
/**
 * Longest a possible trigger waits for the shell to say whether its line is
 * empty, queue included; the query itself gives up sooner (see LineEditor.query).
 */
const LINE_QUERY_WAIT_MS = 150;
/** Longest the rewrite hotkey waits for the shell to say what an Enter did; then it goes on as it would anyway. */
const ENTER_DECISION_WAIT_MS = 1000;
const RESIZE_SETTLE_MS = 50;
/** How long output that might begin a shell marker is held before it goes to the terminal anyway. */
const MARKER_HOLD_MS = 50;
/** Busy this long with nothing drawing, Shelly gives the prompt back (see armWatchdog). */
const BUSY_WATCHDOG_MS = Number(process.env.SHELLY_BUSY_WATCHDOG_MS) > 0 ? Number(process.env.SHELLY_BUSY_WATCHDOG_MS) : 5000;
/** Longest Shelly waits for a prompt it asked for before carrying on anyway. */
const PROMPT_WAIT_MS = Number(process.env.SHELLY_PROMPT_WAIT_MS) > 0 ? Number(process.env.SHELLY_PROMPT_WAIT_MS) : 1500;
const NO_HOOKS_PROMPT_WAIT_MS = 100;
/**
 * Longest keys wait while Shelly sets the shell's line (see returnAfter);
 * the line editor's own requests give up after a second, but may queue.
 */
const LINE_SET_WAIT_MS = Number(process.env.SHELLY_LINE_SET_WAIT_MS) > 0 ? Number(process.env.SHELLY_LINE_SET_WAIT_MS) : 2500;
const BELL = '\u0007';
/** Moves the cursor up one row: onto the last line Shelly printed, which the shell's newline then leaves. */
const CURSOR_UP = '\u001b[A';

export interface ShellyOptions {
  readonly host: HostTerminal;
  readonly shell: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly triggers?: readonly string[];
  readonly rewriteHotkeys?: readonly string[];
  /** The daemon connection; tests may pass their own. Loaded on first use otherwise. */
  readonly link?: DaemonLink;
  /** Test seam: start the shell some other way (a fake). */
  readonly spawnShell?: (options: ShellSessionOptions) => ShellLike;
}

/** What Shelly needs of the shell process. */
export type ShellLike = Pick<ShellSession, 'onData' | 'onExit' | 'write' | 'resize' | 'kill' | 'isShellInForeground'>;

/** Keys that mean something now and never later: Ctrl-C reaches the shell at once; Ctrl-D is dropped. */
const INTERRUPT = '\u0003';
const EOF_KEY = '\u0004';

/** CSI finals that draw (move, erase, insert, delete, scroll): what dropping drawing removes. */
const DRAWING_CSI_FINALS = new Set('@ABCDEFGHIJKLMPSTXZ`abdefgrsu'.split(''));

/**
 * Shell output Shelly drops (a prompt drawn relative to a position that is
 * no longer there), minus the drawing: text, line breaks, cursor moves and
 * erases go; everything else stays, because the shell depends on it.
 * Queries (fish 4 asks where the cursor is and waits for the answer), mode
 * changes (bracketed paste, the kitty keyboard protocol), OSC and DCS.
 */
export const withoutDrawing = (data: string): string => {
  let kept = '';
  const sequence = /\u001b(?:\[([0-9;:?<>=!]*)[ -/]*([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|P[\s\S]*?\u001b\\|[\s\S])/g;
  for (const match of data.matchAll(sequence)) {
    const [text, params, final] = match;
    if (final !== undefined) {
      // CSI: `u` and `s` with a private prefix are kitty keyboard requests, not cursor save/restore.
      const kitty = (final === 'u' || final === 's') && /^[?<>=]/.test(params ?? '');
      if (kitty || !DRAWING_CSI_FINALS.has(final)) {
        kept += text;
      }
    } else if (text.startsWith('\u001b]') || text.startsWith('\u001bP') || text === '\u001b=' || text === '\u001b>') {
      kept += text;
    }
  }
  return kept;
};

/**
 * Typed text worth replaying once the shell has its line back: printable
 * characters only. A stale Enter, Ctrl-C, arrow or escape sequence typed
 * while Shelly drew could act on the next command.
 */
export const printableOnly = (text: string): string =>
  text
    .replace(/\u001b\[[0-9;?<>=]*[ -/]*[@-~]|\u001bO.|\u001b[\s\S]?/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';

/**
 * Keys typed while Shelly had the terminal, as they may reach the shell:
 * printable text, never a key that acts (Enter, arrows, control keys).
 * A bracketed paste goes whole only when `pastes` (the shell has bracketed
 * paste on now: it inserts a paste, newlines included, without running
 * it). Otherwise its markers would be text and its newlines Enter, so it
 * goes as one line of text, newlines and tabs made spaces.
 */
export const replayable = (text: string, { pastes }: { readonly pastes: boolean }): string => {
  let kept = '';
  let rest = text;
  for (;;) {
    const start = rest.indexOf(PASTE_START);
    const end = start < 0 ? -1 : rest.indexOf(PASTE_END, start + PASTE_START.length);
    if (start < 0 || end < 0) {
      return kept + printableOnly(rest);
    }
    const pasted = rest.slice(start + PASTE_START.length, end);
    kept += printableOnly(rest.slice(0, start))
      + (pastes ? PASTE_START + pasted + PASTE_END : printableOnly(pasted.replace(/\r\n|[\r\n\t]/g, ' ')));
    rest = rest.slice(end + PASTE_END.length);
  }
};

/**
 * Where keystrokes go.
 * - shell:   straight to the shell, watching for a trigger.
 * - capturing: the rewrite hotkey was pressed and Shelly is taking the
 *   shell's line; input is queued, but shell output (the cleared line) shows.
 * - opening: a trigger fired and Shelly is getting ready to draw; input is queued.
 * - overlay: to Shelly's input line.
 * - busy: Shelly is drawing below the prompt (an agent turn, an answer).
 *   Keys go to what it is drawing, the rest is queued for the shell, and
 *   shell output is held, until the shell has its line back.
 * - returning: Shelly asked the shell for a new prompt and waits for it to
 *   be drawn; input is queued, shell output (the prompt) shows.
 */
type Mode = 'shell' | 'capturing' | 'opening' | 'overlay' | 'busy' | 'returning';

/**
 * Whether the cursor is at the start of a line after `data` (given where it
 * was before): its last character that moves the cursor is a line feed or a
 * carriage return. Escape sequences (a shell's mode switches, say) do not
 * count, nor does one cut off at the end (see `cutOffEscape`). More than
 * 4 KB after the last line break counts as text without a look.
 */
export const endsAtLineStart = (data: string, before: boolean): boolean => {
  // Only what follows the last line break can decide it, so only that tail
  // is examined: this runs on every chunk of shell output.
  const lineBreak = Math.max(data.lastIndexOf('\n'), data.lastIndexOf('\r'));
  const tail = data.slice(lineBreak + 1);
  if (tail.length > 4096) {
    return false; // That much after a line break is text, whatever else it holds.
  }
  const printable = tail
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][0-9A-Za-z]|[^[\]()])/g, '')
    // A sequence cut off at the end of the chunk is not text either.
    .replace(/\u001b(?:\[[0-?]*[ -/]*|\][^\u0007\u001b]*|[()])?$/, '');
  return printable.length > 0 ? false : lineBreak >= 0 || before;
};

/** An escape sequence cut off at the end of `data`, to read with the next chunk; empty when there is none. */
export const cutOffEscape = (data: string): string => {
  const start = data.lastIndexOf('\u001b');
  if (start === -1 || data.length - start > 256) {
    return '';
  }
  const rest = data.slice(start);
  return /^\u001b(?:\[[0-?]*[ -/]*|\][^\u0007\u001b]*|[()])?$/.test(rest) ? rest : '';
};

/** At most this many notes are kept; a burst keeps the newest. */
export const MAX_NOTES = 3;

/** Notes that pile up are kept together, each once, newest last. */
export const joinNotes = (...lists: readonly (readonly string[])[]): string[] => {
  const distinct: string[] = [];
  for (const note of lists.flat()) {
    const at = distinct.indexOf(note);
    if (at !== -1) {
      distinct.splice(at, 1);
    }
    distinct.push(note);
  }
  return distinct.slice(-MAX_NOTES);
};

const showNotes = (notes: readonly string[]): string => notes.join(' · ');

/**
 * A transparent proxy between the terminal and the user's shell. Until a
 * trigger is typed, every byte passes through untouched in both directions.
 */
export class Shelly {
  private readonly host: HostTerminal;
  private readonly shell: ShellLike;
  private readonly detector: TriggerDetector;
  private readonly colorDepth: ColorDepth;
  /** Reads the shell hooks' markers; absent for shells without hooks. */
  private readonly markers: ShellMarkerParser | undefined;
  /** Reads and sets the shell's input line; absent for shells without hooks. */
  private readonly lineEditor: LineEditor | undefined;
  private readonly rewriteHotkeys: readonly string[];
  /** What the input was opened for, from the trigger until the shell has its line back. */
  private open: OpenInput | undefined;
  /** A notice Shelly drew below the shell's line, erased before the next key or the shell's output. */
  private noticeBelow: BelowLineNotice | undefined;
  /** How much of `queuedInput` was typed before bash 3.2's notice was on screen: after it, keys are for the shell. */
  private typedBeforeNotice: number | undefined;
  /** A note for the user that found the shell busy (or a line being typed): printed above the next prompt. */
  private pendingNotes: string[] = [];
  /** The notes drawn below the line right now, if `noticeBelow` is them: a later note joins them. */
  private shownNotes: string[] = [];
  /** Keys handled so far, to tell whether the user typed while Shelly asked where the cursor is. */
  private inputCount = 0;
  /** The shell's output so far ended a line (the cursor is at the start of one). */
  private outputEndedLine = true;
  /** An escape sequence the shell's last output chunk cut off, read with the next one. */
  private outputCarry = '';
  /** Where keys go in `busy` mode; returns whether they were used. */
  private busyKeys: ((data: string) => boolean) | undefined;
  private readonly commands: CommandLog;
  /** The daemon link: a small module, loaded at the first prompt to start the daemon. */
  private linkLoad: Promise<DaemonLink> | undefined;
  private link: DaemonLink | undefined;
  private readonly initialCwd: string;
  private flows: Flows | undefined;
  private warmupStarted = false;
  private readonly shellPath: string;
  private readonly env: NodeJS.ProcessEnv;
  /** Looked up in the background once the shell is running. */
  private environment: Promise<EnvironmentInfo> | undefined;
  /**
   * The UI (OpenTUI) and the daemon connection, loaded on first use (see
   * loadUi), so a terminal that never uses Shelly never pays for them.
   */
  private overlay: InlineOverlay | undefined;
  private overlayLoad: Promise<InlineOverlay | undefined> | undefined;
  private overlayUnavailable = false;
  private disposed = false;
  /** The shell's queries on the terminal, so their answers can be told from keys. */
  private readonly replies = new TerminalReplies();
  private mode: Mode = 'shell';
  private queuedInput = '';
  /** Shell output that arrives while Shelly owns the input line, replayed when it hands back. */
  private heldShellOutput: string[] = [];
  private triggerHoldTimer: NodeJS.Timeout | undefined;
  /** Counts trigger holds, so a hold's late release never releases a newer one. */
  private holds = 0;
  /**
   * Keys held while the shell answers something they depend on: whether its
   * line is empty (a trigger may be starting), or what an Enter did (before
   * the rewrite hotkey). Undefined when nothing is held.
   */
  private heldInput: string | undefined;
  /** Placeholders in the command fast mode just placed, while Shelly follows the line (see placeholders.ts). */
  private placeholders: PlaceholderSession | undefined;
  /** The placeholder session is setting the line: keys typed meanwhile wait here, in order. */
  private placeholderSetting = false;
  private placeholderPending = '';
  private resizeTimer: NodeJS.Timeout | undefined;
  private markerHoldTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  /** A resize that came while Shelly drew: the shell gets it once it has its line back. */
  private pendingShellSize: TerminalSize | undefined;
  private resizedWhileOpening = false;
  /** Bumped by every claim: a release names the claim it gives back. */
  private claimToken = 0;
  /** Waiting for the shell to draw the prompt Shelly asked for: then this runs. */
  private promptWait: {
    sawCwd: boolean;
    readonly run: () => void;
    readonly timer: NodeJS.Timeout;
    /** Output before the new prompt's marker is dropped (see forwardShellOutput). */
    readonly dropping: boolean;
    dropped: string;
  } | undefined;

  constructor(options: ShellyOptions) {
    this.host = options.host;
    this.shellPath = options.shell;
    this.env = options.env;
    this.initialCwd = options.cwd;
    this.link = options.link;
    this.colorDepth = detectColorDepth(options.env);
    const lineEditor = new LineEditor({
      write: (data) => this.shell.write(data),
      isShellInForeground: () => this.shell.isShellInForeground(),
    });
    const integration = prepareShellIntegration(options.shell, options.env, undefined, lineEditor.lineFile);
    if (!integration) {
      lineEditor.dispose();
    }
    this.lineEditor = integration && lineEditor;
    this.rewriteHotkeys = options.rewriteHotkeys ?? DEFAULT_REWRITE_HOTKEYS;
    this.markers = integration && new ShellMarkerParser(integration.nonce);
    this.commands = new CommandLog({ columns: () => this.host.size.cols });
    this.shell = (options.spawnShell ?? ((spawnOptions) => ShellSession.spawn(spawnOptions)))({
      shell: options.shell,
      args: integration?.args ?? [],
      cwd: options.cwd,
      env: { ...options.env, ...integration?.env, SHELLY: '1' },
      size: options.host.size,
    });
    this.detector = new TriggerDetector({
      triggers: options.triggers ?? DEFAULT_TRIGGERS,
      isEnabled: () => !this.overlayUnavailable && this.shell.isShellInForeground(),
      canAskLine: () => this.mode === 'shell' && Boolean(this.lineEditor?.canQuery && this.lineEditor.isAtPrompt),
    });
  }

  /** Proxy the terminal until the shell exits. Resolves with the shell's exit code. */
  run(): Promise<number> {
    return new Promise((resolve) => {
      const stopResizing = this.host.onResize((size) => this.handleResize(size));
      this.shell.onData((data) => this.handleShellOutput(data));
      this.shell.onExit((exitCode) => {
        stopResizing();
        void this.dispose().then(() => resolve(exitCode));
      });
      this.host.start((data) => this.handleInput(data));
      this.environment = describeEnvironment(this.shellPath, this.env);
    });
  }

  /** Ask the shell to exit, e.g. on SIGTERM; `run()` resolves once it has. */
  terminate(): void {
    this.shell.kill();
  }

  /**
   * Load the UI and connect to the daemon, once. Called when Shelly is
   * about to be used: the first character of a trigger typed at an empty
   * prompt (`:` of `::`), the rewrite hotkey, or a trigger itself. Loading
   * OpenTUI takes tens of milliseconds, so starting on the first character
   * means `::` typed at a normal pace opens as fast as if it were loaded.
   */
  private loadUi(): Promise<InlineOverlay | undefined> {
    this.overlayLoad ??= this.loadOverlay();
    return this.overlayLoad;
  }

  private async loadOverlay(): Promise<InlineOverlay | undefined> {
    try {
      const linkLoad = this.loadLink();
      // The connection loads alongside the UI; a failure here is told when the input opens.
      const connecting = linkLoad.then((link) => link.get());
      connecting.catch(() => undefined);
      const [{ InlineOverlay }, { Flows }, link] = await Promise.all([
        import('./ui/inline-overlay.js'),
        import('./client/flows.js'),
        linkLoad,
      ]);
      if (this.disposed) {
        return undefined;
      }
      const overlay = new InlineOverlay(this.host, new CommandRegistry(BUILTIN_COMMANDS), this.colorDepth, {
        onSubmit: (text) => this.open && this.flows?.submit(this.open, text),
        onCancel: () => this.open && this.flows?.cancel(this.open),
      });
      this.overlay = overlay;
      const flows = new Flows(this.flowHost(overlay, link));
      this.flows = flows;
      void connecting.then((client) => flows.connected(client), () => undefined);
      return overlay;
    } catch (error) {
      // Keep working as a plain shell; triggers simply pass through.
      this.overlayUnavailable = true;
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`shelly: input UI unavailable, running as a plain shell (${reason})\r\n`);
      return undefined;
    }
  }

  /** The daemon link module is small and plain, but still not needed before the first prompt. */
  private loadLink(): Promise<DaemonLink> {
    this.linkLoad ??= this.link
      ? Promise.resolve(this.link)
      : import('./client/daemon-link.js').then(({ DaemonLink }) => {
        this.link = new DaemonLink({ env: this.env });
        return this.link;
      });
    return this.linkLoad;
  }

  /** What the agent and fast flows get to work with. */
  private flowHost(overlay: InlineOverlay, link: DaemonLink): FlowHost {
    return {
      terminal: this.host,
      colorDepth: this.colorDepth,
      overlay,
      link,
      commands: this.commands,
      lineEditor: this.lineEditor,
      home: this.env.HOME || homedir(),
      notice: (text) => this.notice(text),
      configPath: configPathForDisplay(this.env),
      shellyHome: shellyHome(this.env),
      recordsCommands: this.markers !== undefined,
      cwd: () => this.commands.cwd ?? this.initialCwd,
      environment: () => (this.environment ??= describeEnvironment(this.shellPath, this.env)),
      claim: (open, onKeys) => this.claim(open, onKeys),
      release: (options, claim) => this.release(options, claim),
    };
  }

  private handleInput(data: string): void {
    this.inputCount++;
    this.eraseNoticeBelow();
    // In every mode, the terminal's answers to the shell's queries go to it
    // at once (see passReplies); what is left are keys, routed by mode.
    const keys = this.passReplies(data);
    if (!keys) {
      return;
    }
    switch (this.mode) {
      case 'shell':
        this.handleShellInput(keys);
        break;
      case 'capturing':
      case 'opening':
        this.queuedInput += keys;
        break;
      case 'returning':
        // Ctrl-C means now: it reaches the shell at once. Ctrl-D is dropped
        // (at an empty prompt it would close the shell); the rest waits.
        if (keys.includes(INTERRUPT)) {
          this.shell.write(INTERRUPT);
        }
        this.queuedInput += keys.replaceAll(INTERRUPT, '').replaceAll(EOF_KEY, '');
        break;
      case 'busy':
        if (!this.busyKeys?.(keys)) {
          this.queuedInput += keys;
        }
        break;
      case 'overlay':
        this.overlay?.feed(keys);
        break;
    }
  }

  /**
   * The terminal's answers to the shell's queries go to it now: it is
   * waiting for them, and held, then stripped as not text, they would never
   * reach it. Returns the keys, which wait (a look-alike of an answer with
   * no query waiting, Ctrl+F3 as `ESC[1;5R`, among them).
   */
  private passReplies(data: string): string {
    const { replies, keys } = this.replies.split(data);
    if (replies) {
      this.shell.write(replies);
    }
    return keys;
  }

  /**
   * Keystrokes for the shell, unless they hold the rewrite hotkey and the
   * shell is at its prompt. `mayAsk`/`mayWait` are false when replaying held
   * input: what it waited for is in.
   */
  private handleShellInput(data: string, { mayAsk = true, mayWait = true }: { mayAsk?: boolean; mayWait?: boolean } = {}): void {
    if (this.heldInput !== undefined) {
      this.heldInput += data;
      return;
    }
    if (mayWait && !this.overlayUnavailable && this.lineEditor?.isDeciding && this.rewriteHotkeys.some((key) => data.includes(key))) {
      // Right after an Enter, Ctrl+] belongs to the prompt or to a command,
      // depending on what the Enter did: wait for the shell to say.
      const decided = Promise.race([this.lineEditor.decided(), delay(ENTER_DECISION_WAIT_MS, undefined, { ref: false })]);
      void this.holdInput(data, decided, { mayAsk, mayWait: false });
      return;
    }
    const hotkey = this.overlayUnavailable ? undefined : this.findRewriteHotkey(data);
    if (!hotkey) {
      this.routeToShell(this.detector.push(data, { mayAsk }));
      return;
    }

    this.routeToShell(this.detector.push(data.slice(0, hotkey.start), { mayAsk }));
    if (this.mode !== 'shell') {
      this.queuedInput += data.slice(hotkey.start);
      return;
    }
    if (this.heldInput !== undefined || (mayWait && this.lineEditor?.isDeciding)) {
      // What came before it is being asked about, or was an Enter (the two
      // keys arrive together when typed fast): the rest waits with it.
      this.handleShellInput(data.slice(hotkey.start), { mayAsk, mayWait });
      return;
    }
    if (!this.lineEditor?.isAtPrompt) {
      // What came before it started a command; the rest is that command's.
      this.routeToShell(this.detector.push(data.slice(hotkey.start)));
      return;
    }
    clearTimeout(this.triggerHoldTimer);
    // The line is about to be taken: placeholders end first, so nothing of theirs lands in the capture.
    this.endPlaceholders();
    this.writeToShell(this.detector.release());
    void this.startRewrite(data.slice(hotkey.end));
  }

  private findRewriteHotkey(data: string): { start: number; end: number } | undefined {
    // A shell that can neither hand over its line nor say why not gets the
    // key itself.
    if (!this.lineEditor || !(this.lineEditor.canCapture || this.lineEditor.canJump)) {
      return undefined;
    }
    let found: { start: number; end: number } | undefined;
    for (const hotkey of this.rewriteHotkeys) {
      const start = data.indexOf(hotkey);
      if (start !== -1 && (!found || start < found.start)) {
        found = { start, end: start + hotkey.length };
      }
    }
    // Asking who owns the terminal costs a system call; only for a hotkey.
    return found && this.lineEditor.isAtPrompt ? found : undefined;
  }

  /**
   * Keys for the shell's line, through the placeholder session while there
   * is one: it may set the line instead (a placeholder replaced, the cursor
   * on the next one) or hold an Enter. Keys typed while it sets the line wait.
   */
  private sendKeys(data: string): void {
    if (!data) {
      return;
    }
    if (this.placeholderSetting) {
      this.placeholderPending += data;
      return;
    }
    const session = this.placeholders;
    if (!session) {
      this.writeToShell(data);
      return;
    }
    this.runPlaceholderSteps(session, session.input(data));
  }

  private runPlaceholderSteps(session: PlaceholderSession, steps: readonly PlaceholderStep[]): void {
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!;
      if (step.type === 'forward') {
        this.writeToShell(step.data);
        continue;
      }
      // The line holds a command, whatever the detector made of the keys (an Enter that was held, say).
      this.detector.markLineUnknown();
      if (step.type === 'notice') {
        const editor = this.lineEditor;
        void (editor?.canNotify ? editor.notify(step.text) : Promise.reject(new Error('no notices'))).catch(() => {
          if (!this.disposed) {
            this.host.write(BELL);
          }
        });
        continue;
      }
      const editor = this.lineEditor;
      if (!editor) {
        this.endPlaceholders();
        continue;
      }
      this.placeholderSetting = true;
      const rest = steps.slice(index + 1);
      const done = editor.restore({ buffer: step.line, cursor: step.cursor }).then(
        () => true,
        () => false,
      ).then((set) => {
        this.placeholderSetting = false;
        if (this.disposed) {
          return;
        }
        if (!set) {
          // The shell did not take it: the line is as it was, and the session cannot follow it.
          this.host.write(BELL);
          session.end();
          if (this.placeholders === session) {
            this.placeholders = undefined;
          }
        }
        const pending = this.placeholderPending;
        this.placeholderPending = '';
        if (set && this.placeholders === session) {
          this.runPlaceholderSteps(session, rest);
        } else {
          for (const step of rest) {
            if (step.type === 'forward') {
              this.writeToShell(step.data);
            }
          }
        }
        this.sendKeys(pending);
      });
      // Keys typed meanwhile wait for the line, then take the whole way in order (a trigger, the
      // rewrite hotkey). Keys already past the detector wait in placeholderPending instead.
      if (this.heldInput === undefined) {
        void this.holdInput('', done, {});
      }
      return;
    }
    if (session.ended && this.placeholders === session) {
      this.placeholders = undefined;
    }
  }

  /** Stop following placeholders: the line is the shell's alone. Keys waiting on a set still follow it. */
  private endPlaceholders(): void {
    this.placeholders?.end();
    this.placeholders = undefined;
  }

  /** Keystrokes typed for the shell (not ones Shelly sends itself). */
  private writeToShell(data: string): void {
    const filtered = this.lineEditor ? this.lineEditor.filterInput(data) : data;
    if (filtered) {
      this.shell.write(filtered);
    }
  }

  private routeToShell(actions: TriggerAction[]): void {
    clearTimeout(this.triggerHoldTimer);

    for (const action of actions) {
      if (action.type === 'forward') {
        this.sendKeys(action.data);
      } else if (action.type === 'ask') {
        void this.askLine(action.pending);
        return;
      } else if (action.onPlacedLine) {
        this.endPlaceholders();
        if (this.lineEditor?.canCapture && this.lineEditor.isAtPrompt) {
          // Asking again about the command Shelly just placed: take it, as the rewrite hotkey does.
          void this.startRewrite(action.remainder, action.trigger);
        } else {
          // The line cannot be taken now: the trigger is text on it, and the keys after it go on as typed.
          this.detector.markLineUnknown();
          this.writeToShell(action.trigger);
          if (action.remainder) {
            this.routeToShell(this.detector.push(action.remainder));
          }
        }
        return;
      } else {
        void this.openOverlay(action.trigger, action.remainder);
        return;
      }
    }

    if (this.detector.isHolding) {
      // A trigger may be coming: get the UI ready for it.
      void this.loadUi();
      const hold = ++this.holds;
      this.triggerHoldTimer = setTimeout(() => {
        // A key typed in time may still wait to be read, if loading kept the
        // event loop busy past the timer: read input first, then decide.
        setImmediate(() => {
          if (hold === this.holds && this.detector.isHolding) {
            this.sendKeys(this.detector.release());
          }
        });
      }, TRIGGER_HOLD_MS);
    }
  }

  /**
   * A trigger may be starting on a line the detector lost track of (after
   * history recall, say): hold the keys while the shell says what its line
   * holds, then let the detector look at them again. A shell at its prompt
   * answers within milliseconds; see LineEditor.query for the limit.
   */
  private askLine(pending: string): Promise<void> {
    // The query waits behind anything else the line editor is doing (a late
    // restore, say), so the keys wait no longer than this in all; an answer
    // after that is too late to count.
    let late = false;
    const answered = this.lineEditor!.query().then((result) => {
      if (late) {
        return;
      }
      if (result.status === 'captured') {
        const { buffer, cursor } = result.line;
        if (buffer === '') {
          this.detector.markLineEmpty();
        } else if (cursor === buffer.length && !buffer.includes('\n')) {
          this.detector.markLineTyped([...buffer].length);
        }
      }
    });
    const limit = delay(LINE_QUERY_WAIT_MS, undefined, { ref: false }).then(() => {
      late = true;
    });
    return this.holdInput(pending, Promise.race([answered, limit]), { mayAsk: false });
  }

  /** Hold `data`, and whatever is typed after it, until `until` settles; then handle it all in order. */
  private async holdInput(data: string, until: Promise<unknown>, replay: { mayAsk?: boolean; mayWait?: boolean }): Promise<void> {
    this.heldInput = data;
    await until.catch(() => undefined);
    const held = this.heldInput;
    this.heldInput = undefined;
    if (this.disposed) {
      return;
    }
    if (this.mode === 'shell') {
      this.handleShellInput(held, replay);
    } else {
      this.queuedInput += this.passReplies(held);
    }
  }

  private handleShellOutput(data: string): void {
    if (this.noticeBelow) {
      // The shell never knows the notice is there, so it can always go
      // first; left, the shell's drawing would land around it.
      this.host.write(eraseBelowLine(this.noticeBelow));
      this.noticeBelow = undefined;
      this.shownNotes = [];
    }
    if (!this.markers) {
      this.forwardShellOutput(data);
      return;
    }

    clearTimeout(this.markerHoldTimer);
    this.applyShellOutput(this.markers.push(data));
    if (this.markers.isHoldingPartialPrefix) {
      const markers = this.markers;
      this.markerHoldTimer = setTimeout(() => this.applyShellOutput(markers.flush()), MARKER_HOLD_MS);
    }
  }

  private applyShellOutput(segments: ShellOutputSegment[]): void {
    for (const segment of segments) {
      if (segment.type === 'event') {
        this.commands.handle(segment.event);
        this.lineEditor?.handleEvent(segment.event);
        if (segment.event.type === 'cwd' || segment.event.type === 'exec') {
          // A command ran, or a new prompt: the line placeholders were on is gone.
          this.endPlaceholders();
        }
        if (segment.event.type === 'cwd') {
          this.warmUp();
          this.printPendingNotice();
          if (this.promptWait) {
            this.promptWait.sawCwd = true;
          }
        } else if (segment.event.type === 'exec') {
          this.flows?.commandStarted();
        }
      } else {
        this.lineEditor?.observeOutput(segment.data);
        this.commands.recordOutput(segment.data);
        this.forwardShellOutput(segment.data);
        if (this.promptWait?.sawCwd) {
          // The prompt is being drawn, so the line editor has the terminal again.
          this.promptReady();
        }
      }
    }
  }

  private forwardShellOutput(data: string): void {
    const wait = this.promptWait;
    if (this.mode === 'returning' && wait?.dropping && !wait.sawCwd) {
      // Before the new prompt: the shell's own newline, and any repaint of the
      // old prompt it still had to do (fish 3 after a resize), all drawn
      // relative to where it thought it was. The new prompt replaces them.
      wait.dropped += data;
      this.toTerminal(withoutDrawing(data));
      return;
    }
    if (this.mode === 'shell' || this.mode === 'capturing' || this.mode === 'returning') {
      this.toTerminal(data);
    } else {
      this.heldShellOutput.push(data);
    }
  }

  /**
   * The shell has drawn its first prompt: start the daemon now (a socket
   * probe, maybe a spawn; cheap for the client), so it is up by the time
   * the user first asks. The connection and the UI wait for first use.
   */
  private warmUp(): void {
    if (this.warmupStarted || this.disposed) {
      return;
    }
    this.warmupStarted = true;
    void this.loadLink().then((link) => link.startDaemon()).catch(() => undefined);
  }

  /**
   * A one-line note for the user (a turn finished in the background, say),
   * muted. At an empty prompt Shelly draws it below the line, where it stays
   * until the next key or the shell's output; with the shell busy or a line
   * being typed, it is printed above the next prompt instead.
   */
  private notice(text: string): void {
    const line = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
    if (!line || this.disposed) {
      return;
    }
    if (this.mode !== 'shell' || !this.lineEditor?.isAtPrompt || !this.detector.isLineEmpty) {
      this.pendingNotes = joinNotes(this.pendingNotes, this.shownNotes, [line]);
      return;
    }
    const typed = this.inputCount;
    void this.host.queryCursorPosition().then(
      (cursor) => {
        // Only on the line as it was asked about: a key since, and the cursor may be elsewhere.
        if (this.disposed || this.inputCount !== typed || this.mode !== 'shell' || !this.lineEditor?.isAtPrompt || !this.detector.isLineEmpty) {
          this.pendingNotes = joinNotes(this.pendingNotes, [line]);
          return;
        }
        const notes = joinNotes(this.pendingNotes, this.shownNotes, [line]);
        this.eraseNoticeBelow();
        const drawn = drawBelowLine(showNotes(notes), cursor, this.host.size);
        this.host.write(drawn.output);
        this.noticeBelow = drawn.notice;
        this.shownNotes = notes;
        this.pendingNotes = [];
      },
      () => {
        this.pendingNotes = joinNotes(this.pendingNotes, [line]);
      },
    );
  }

  /** The shell is about to draw a prompt: the note that waited for it goes just above. */
  private printPendingNotice(): void {
    if (this.pendingNotes.length === 0 || this.mode !== 'shell') {
      return;
    }
    const line = showNotes(this.pendingNotes);
    this.pendingNotes = [];
    this.host.write(`${this.outputEndedLine ? '\r' : '\r\n'}\u001b[2m${line}\u001b[0m\r\n`);
    this.outputEndedLine = true;
  }

  private async openOverlay(trigger: string, remainder: string, rewrite?: OpenInput['rewrite']): Promise<void> {
    // The input shows where things stand (a turn that finished, say): the note is not needed.
    this.pendingNotes = [];
    this.endPlaceholders();
    this.mode = 'opening';
    this.open = { trigger, mode: trigger === '__' ? 'fast' : 'agent', rewrite };
    this.queuedInput = remainder;

    // The UI first: loading it keeps the event loop busy, and a cursor query
    // asked meanwhile could time out with its answer waiting to be read.
    const overlay = await this.loadUi();
    const cursor = await this.host.queryCursorPosition().catch((): CursorPosition | undefined => undefined);

    const flows = this.flows;
    if (!overlay || !flows || !cursor || this.disposed) {
      // Nowhere to draw: what was typed belongs to the shell after all, as
      // text on its line, never run (an Enter typed for Shelly is not one for the shell).
      const typed = this.queuedInput;
      this.queuedInput = '';
      this.mode = 'shell';
      this.resizedWhileOpening = false;
      this.flushHeldShellOutput();
      const rewrite = this.open?.rewrite;
      this.open = undefined;
      if (rewrite) {
        // Keys typed while the line goes back wait for it, as in release.
        this.returnAfter(this.putLineBack(rewrite), (set) => this.replayTyped(typed, '', { pastes: set }));
      } else {
        this.replayTyped(typed, trigger);
      }
      return;
    }

    this.mode = 'overlay';
    const open = this.open!;
    if (this.resizedWhileOpening) {
      this.resizedWhileOpening = false;
      this.scheduleRelayout();
    }
    overlay.open(cursor, trigger, this.queuedInput, flows.openOptions(open));
    this.queuedInput = '';
    flows.opened(open);
  }

  /**
   * The rewrite hotkey, at the prompt: take the line the user was typing.
   * Also a trigger typed right after a command Shelly placed (`trigger`):
   * that line is taken the same way, and the input opens in its mode.
   */
  private async startRewrite(remainder: string, trigger?: string): Promise<void> {
    const editor = this.lineEditor!;
    this.endPlaceholders();
    this.mode = 'capturing';
    this.queuedInput = remainder;
    this.typedBeforeNotice = undefined;
    // The UI loads only once the line is captured (openOverlay), never
    // before or meanwhile: the capture is of the shell as it is when the key
    // is pressed, and loading keeps the event loop busy, so the capture's
    // wait for the shell's answer (or, below, bash 3.2's cursor queries)
    // could time out with the answer waiting to be read.
    // bash 3.2 can never hand its line over. Without it there is nothing to
    // rewrite (fast mode would not see what the user typed), so the input
    // does not open there: the line stays as it is, with a notice below.
    if (!editor.canCapture) {
      await this.sayNeedsBash4(editor);
    }
    const result = editor.canCapture
      ? await editor.tryCapture().catch((): CaptureResult => ({ status: 'failed', reason: 'no-answer' }))
      : undefined;
    if (this.disposed) {
      return;
    }
    if (result?.status === 'captured') {
      this.onRewriteHotkey(result.line, trigger ?? '__');
      return;
    }
    // The shell still has the line (or, answering late, has it put back),
    // so the input does not open: say so below the line instead.
    this.mode = 'shell';
    this.detector.markLineUnknown();
    this.flushHeldShellOutput();
    if (result) {
      void this.sayLineUnreadable();
    }
    const typed = this.queuedInput;
    this.queuedInput = '';
    // Typed for Shelly's input, which never opened: text on the line at most,
    // never an Enter. Once bash 3.2's notice said it would not open, keys are
    // the shell's again, as typed.
    const cut = this.typedBeforeNotice ?? typed.length;
    this.typedBeforeNotice = undefined;
    // A trigger typed after a placed command goes to the line as the text it was.
    this.replayTyped(typed.slice(0, cut), trigger ?? '');
    if (typed.length > cut) {
      this.handleInput(typed.slice(cut));
    }
  }

  /**
   * Keys typed for Shelly during a transition that came to nothing, now for
   * the shell: Ctrl-C still interrupts; after it, or without it, only the
   * text goes (see replayable), straight to the line, unexecuted.
   */
  private replayTyped(typed: string, prefix = '', { pastes = true }: { readonly pastes?: boolean } = {}): void {
    if (this.disposed || (!typed && !prefix)) {
      return;
    }
    // A key erases bash 3.2's notice before it reaches the shell, replayed or not.
    this.eraseNoticeBelow();
    const interrupt = typed.lastIndexOf(INTERRUPT);
    if (interrupt >= 0) {
      this.shell.write(INTERRUPT);
      this.detector.markLineEmpty();
    }
    const text = (interrupt >= 0 ? '' : prefix) + this.replayable(typed.slice(interrupt + 1), { pastes });
    if (text) {
      this.detector.markLineUnknown();
      this.writeToShell(text);
    }
  }

  private eraseNoticeBelow(): void {
    if (this.noticeBelow) {
      this.host.write(eraseBelowLine(this.noticeBelow));
      this.noticeBelow = undefined;
      this.shownNotes = [];
    }
  }

  /**
   * Have the shell show, below its line, that Shelly could not read it. A
   * shell that did not answer may still be busy (in a widget that runs a
   * program, say), so wait for it to be back at its prompt; keys never go
   * to a program it started.
   */
  private async sayLineUnreadable(): Promise<void> {
    const editor = this.lineEditor!;
    for (let waited = 0; !editor.isAtPrompt && waited < NOTICE_WAIT_MS && !this.disposed; waited += NOTICE_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, NOTICE_POLL_MS));
    }
    if (this.disposed) {
      return;
    }
    const shown = editor.canNotify && editor.isAtPrompt
      ? await editor.notify(LINE_UNREADABLE).then(() => true, () => false)
      : false;
    if (!shown && !this.disposed) {
      this.host.write(BELL);
    }
  }

  /**
   * bash 3.2: draw the notice below the line the shell keeps, and keep
   * track of it until a key or the shell's output erases it. Keys typed
   * meanwhile wait in `queuedInput`, and reach `handleInput` (which erases
   * it) only once it is tracked. Unsure where the line ends, Shelly rings
   * the bell instead: a notice in the wrong row would cover the line.
   */
  private async sayNeedsBash4(editor: LineEditor): Promise<void> {
    const found = await this.findLineEnd(editor);
    if (this.disposed) {
      return;
    }
    if (!found.end) {
      this.host.write(BELL);
      return;
    }
    const drawn = drawBelowLine(LINE_NOT_READABLE_HERE, found.end, this.host.size);
    this.host.write(drawn.output);
    this.typedBeforeNotice = this.queuedInput.length;
    if (found.moved) {
      await editor.jumpBack();
    }
    if (!this.disposed) {
      // After the shell's move back, whose output would erase it. Any note
      // shown below the line was erased by the Ctrl+] that led here, so
      // there is nothing for a later note to join.
      this.noticeBelow = drawn.notice;
      this.shownNotes = [];
    }
  }

  /**
   * bash 3.2: where the shell's line ends on screen, with the shell's cursor
   * moved there (`moved`; it goes back with `jumpBack`). An empty line ends
   * where the cursor is. The end counts only when the shell wrote something
   * for the move, nothing more came while the terminal was asked, and it is
   * not before where the cursor was: a slow shell is not mistaken for one
   * that has moved. Otherwise there is no `end`, and the cursor is back.
   */
  private async findLineEnd(editor: LineEditor): Promise<{ readonly end?: CursorPosition; readonly moved: boolean }> {
    const query = (): Promise<CursorPosition | undefined> =>
      this.host.queryCursorPosition().catch((): CursorPosition | undefined => undefined);
    const origin = await query();
    if (!origin || this.detector.isLineEmpty) {
      return { end: origin, moved: false };
    }
    const move = await editor.jumpToLineEnd();
    if (move === 'unsupported') {
      return { moved: false };
    }
    let end: CursorPosition | undefined;
    for (let attempt = 0; move === 'moved' && !end && attempt < FIND_END_ATTEMPTS && !this.disposed; attempt++) {
      const before = editor.outputCount;
      const at = await query();
      if (at && editor.outputCount === before) {
        end = at;
      } else {
        await new Promise((resolve) => setTimeout(resolve, FIND_END_RETRY_MS));
      }
    }
    if (end && !isBefore(end, origin)) {
      return { end, moved: true };
    }
    await editor.jumpBack();
    return { moved: false };
  }

  /**
   * The rewrite hotkey was pressed at the prompt. `captured` is the line the
   * user was typing, now cleared from the shell's input line. Not called
   * when a capture fails: the line is not Shelly's then. Opens fast mode's
   * input to rewrite it; the line comes back as it was unless a command
   * takes its place.
   */
  private onRewriteHotkey(captured: CapturedLine, trigger: string): void {
    void this.openOverlay(trigger, this.queuedInput, { captured });
  }

  /** Put back the line a rewrite took, if it took one; rejects if the shell would not take it. */
  private putLineBack(rewrite: NonNullable<OpenInput['rewrite']>): Promise<void> | undefined {
    if (!rewrite.captured.buffer) {
      return undefined;
    }
    this.detector.markLineUnknown();
    return this.lineEditor?.restore(rewrite.captured);
  }

  /** Keys typed for Shelly, as the shell may take them now (see replayable). */
  private replayable(text: string, { pastes = true }: { readonly pastes?: boolean } = {}): string {
    return replayable(text, { pastes: pastes && this.lineEditor?.takesPastes === true });
  }

  /**
   * Back to the shell once Shelly has set its line (`lineSet`, if any):
   * keys typed meanwhile wait (mode `returning`), since they would land
   * under the set and be overwritten. Then `then` runs, and the keys follow.
   * A set that fails, or takes longer than LINE_SET_WAIT_MS, never keeps
   * the user out: the keys go on anyway, as printable text only.
   */
  private returnAfter(lineSet: Promise<unknown> | undefined, then?: (set: boolean) => void): void {
    if (!lineSet) {
      this.backToShell(true, then);
      return;
    }
    this.mode = 'returning';
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), LINE_SET_WAIT_MS);
      timer.unref?.();
    });
    void Promise.race([lineSet.then(() => true, () => false), timedOut]).then((set) => {
      clearTimeout(timer);
      this.backToShell(set, then);
    });
  }

  private backToShell(set: boolean, then?: (set: boolean) => void): void {
    if (this.disposed) {
      return;
    }
    this.mode = 'shell';
    then?.(set);
    const typed = this.replayable(this.queuedInput, { pastes: set });
    this.queuedInput = '';
    if (typed) {
      this.handleInput(typed);
    }
  }

  /**
   * Shelly draws below the prompt: keys go to `onKeys`, shell output waits.
   * Only from the input on screen, the one the flow started from: a flow
   * that finishes after the user closed it and went back to the shell (or
   * opened another) must not take the terminal, or its hand-back's Enter
   * would run what they have typed since. Returns the claim, for
   * `release`, or undefined.
   */
  private claim(open: OpenInput, onKeys: (data: string) => boolean): number | undefined {
    if (this.disposed || this.mode !== 'overlay' || this.open !== open) {
      return undefined;
    }
    this.claimToken++;
    this.mode = 'busy';
    this.busyKeys = onKeys;
    this.armWatchdog();
    return this.claimToken;
  }

  /**
   * The user is never locked out of their shell. While Shelly is busy with
   * nothing on screen to show for it (no turn drawing: an error lost on the
   * way, say), it gives the prompt back after BUSY_WATCHDOG_MS, saying so.
   */
  private armWatchdog(): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (this.disposed || this.mode !== 'busy') {
        return;
      }
      if (this.flows?.isDrawing()) {
        // A turn on screen answers keys itself (Esc, Ctrl-C): look again later.
        this.armWatchdog();
        return;
      }
      this.host.write(`\r\n\u001b[2m(Shelly lost its place; your prompt is back.)\u001b[0m\r\n`);
      this.release({ cursor: 'fresh-line', line: { type: 'as-before' } }, this.claimToken);
    }, BUSY_WATCHDOG_MS);
    this.watchdog.unref?.();
  }

  /**
   * Give the terminal back to the shell: a fresh prompt if Shelly printed
   * below the old one, the line as it should be, then whatever arrived
   * meanwhile (held output, typed keys) in order.
   */
  private release({ cursor, line }: ReleaseOptions, claim?: number): void {
    // Only what Shelly holds can be given back, by whoever holds it: the
    // claim that took the terminal, or (no claim) the open input. A second
    // or late release (an error path, a view that outlived its turn) must
    // not draw another prompt, let alone give away a claim made since.
    const holds = this.mode === 'busy' ? claim === this.claimToken : this.mode === 'overlay' && claim === undefined;
    if (this.disposed || !holds) {
      return;
    }
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    const rewrite = this.open?.rewrite;
    this.open = undefined;
    this.busyKeys = undefined;

    // Anything the shell printed meanwhile goes first, on its own lines. A
    // shell idle at its prompt only draws its line editor (a prompt redrawn
    // on a resize, an async prompt segment), with cursor moves relative to
    // the old prompt further up: drawn down here, it would land on Shelly's
    // output (fish 3 repaints over the last rows) and show the prompt twice.
    // The new prompt replaces all of it; what is not drawing (a query the
    // shell waits on, a mode it set) still goes through.
    const held = this.takeHeldShellOutput();
    if (cursor === 'fresh-line' && this.lineEditor?.isAtPrompt) {
      this.toTerminal(withoutDrawing(held));
    } else if (held) {
      this.toTerminal(cursor === 'fresh-line' && !held.endsWith('\n') ? `${held}\r\n` : held);
    }

    const finish = (): void => {
      if (this.pendingShellSize) {
        this.shell.resize(this.pendingShellSize);
        this.pendingShellSize = undefined;
      }
      this.detector.markLineEmpty();
      let lineSet: Promise<void> | undefined;
      if (line.type === 'set') {
        // Set exactly, cursor at the end; a multi-line command is beyond what the detector follows.
        if (line.text.includes('\n')) {
          this.detector.markLineUnknown();
        } else if (this.lineEditor?.canCapture) {
          // `__` or `::` typed next asks again about this command (see markLinePlaced).
          this.detector.markLinePlaced([...line.text].length);
        } else {
          this.detector.markLineTyped([...line.text].length);
        }
        const slots = this.lineEditor?.canCapture ? findPlaceholders(line.text) : [];
        const session = slots.length > 0 ? new PlaceholderSession(line.text, slots) : undefined;
        this.endPlaceholders();
        this.placeholders = session;
        // With placeholders, the cursor goes to the end of the first: typing replaces it.
        lineSet = (session
          ? this.lineEditor!.restore({ buffer: line.text, cursor: session.initialCursor })
          : this.lineEditor?.replace(line.text))?.catch((error: unknown) => {
          if (this.placeholders === session) {
            this.endPlaceholders();
          }
          if (!this.disposed) {
            this.host.write(BELL);
          }
          throw error;
        });
      } else if (rewrite) {
        lineSet = this.putLineBack(rewrite);
      }
      this.flushHeldShellOutput();
      this.returnAfter(lineSet);
    };

    if (cursor === 'prompt') {
      finish();
    } else {
      // Keys sent before the new prompt is up would be echoed by the
      // terminal driver, and a line set then would be lost: wait for it.
      this.mode = 'returning';
      this.whenPromptReady(finish, this.markers !== undefined);
      this.freshPrompt();
    }
  }

  private whenPromptReady(run: () => void, dropping: boolean): void {
    clearTimeout(this.promptWait?.timer);
    // A shell without hooks never says; give it a moment.
    const timer = setTimeout(() => {
      const wait = this.promptWait;
      if (wait && !wait.sawCwd && wait.dropped.trim()) {
        // No prompt marker came (hooks broken?): a fresh line, so whatever the shell draws next is readable.
        this.host.write('\r\n');
      }
      this.promptReady();
    }, this.markers ? PROMPT_WAIT_MS : NO_HOOKS_PROMPT_WAIT_MS);
    this.promptWait = { sawCwd: false, run, timer, dropping, dropped: '' };
  }

  private promptReady(): void {
    const wait = this.promptWait;
    if (!wait) {
      return;
    }
    this.promptWait = undefined;
    clearTimeout(wait.timer);
    // After this chunk of output has gone to the terminal.
    setImmediate(() => {
      if (!this.disposed) {
        wait.run();
      }
    });
  }

  /**
   * The cursor is at the start of an empty line below Shelly's output, and
   * the shell's line editor still thinks it is at the end of its prompt,
   * further up. Enter on the empty line makes the shell draw a new prompt.
   *
   * With hooks, everything the shell writes before the new prompt's marker
   * (its newline, a late repaint of the old prompt) is dropped, since it is
   * drawn relative to where the shell thought it was, and the prompt then
   * lands on the empty line, however late the shell's other output comes.
   * Without hooks there is no marker: the cursor goes up onto the last
   * printed line first, so the shell's newline brings it back down.
   */
  private freshPrompt(): void {
    if (!this.markers) {
      this.host.write(CURSOR_UP);
    }
    this.shell.write('\r');
  }

  private flushHeldShellOutput(): void {
    this.toTerminal(this.takeHeldShellOutput());
  }

  /**
   * The shell's output, on the terminal at last (whenever and however it gets
   * there): any query in it now waits for an answer, and whether it ended a
   * line is noted for the next note above the prompt.
   */
  private toTerminal(output: string): void {
    if (output) {
      this.replies.asked(output);
      this.host.write(output);
      const seen = this.outputCarry + output;
      this.outputEndedLine = endsAtLineStart(seen, this.outputEndedLine);
      this.outputCarry = cutOffEscape(seen);
    }
  }

  private takeHeldShellOutput(): string {
    const output = this.heldShellOutput.join('');
    this.heldShellOutput = [];
    return output;
  }

  private handleResize(size: TerminalSize): void {
    // Reflowed: the notice is no longer where it was drawn.
    this.noticeBelow = undefined;
    this.shownNotes = [];
    if (this.mode === 'busy' || this.mode === 'returning') {
      // The shell is idle at its prompt and needs no size now. Resized, it
      // would repaint that prompt (and fish 4 asks the terminal where the
      // cursor is) under Shelly's output; the size reaches it once it has its
      // new prompt, which it then redraws in place, as without Shelly.
      this.pendingShellSize = size;
    } else {
      this.shell.resize(size);
    }
    if (this.mode === 'opening') {
      // The input is about to open at a position taken before the resize: re-anchor it once open.
      this.resizedWhileOpening = true;
      return;
    }
    if (this.mode !== 'overlay' && this.mode !== 'busy') {
      return;
    }
    this.scheduleRelayout();
  }

  private scheduleRelayout(): void {
    // Terminals send a burst of resizes while the window is dragged; re-anchor once it settles.
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      if (this.mode === 'busy') {
        this.flows?.relayout();
        return;
      }
      if (this.mode !== 'overlay') {
        return;
      }
      // A query can fail while another is in flight: try once more, else keep the old anchor.
      const query = () => this.host.queryCursorPosition();
      query()
        .catch(() => query())
        .then((cursor) => this.overlay?.relayout(cursor), () => undefined);
    }, RESIZE_SETTLE_MS);
  }

  private async dispose(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.triggerHoldTimer);
    clearTimeout(this.resizeTimer);
    clearTimeout(this.markerHoldTimer);
    clearTimeout(this.promptWait?.timer);
    clearTimeout(this.watchdog);
    // Nothing draws once the terminal is given back: a turn's view goes first.
    this.flows?.dispose();
    this.lineEditor?.dispose();
    this.overlay?.destroy();
    this.host.stop();
    // Detach the thread so another terminal can take it, and close the connection so the process can exit.
    const flows = this.flows;
    await this.link?.dispose(flows ? (client) => flows.goodbye(client) : undefined);
  }
}

const isBefore = (a: CursorPosition, b: CursorPosition): boolean => a.row < b.row || (a.row === b.row && a.col < b.col);
