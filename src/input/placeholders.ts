/*
 * Placeholders in a command fast mode placed on the line: `open <file>.html`.
 * The cursor goes to the end of the first one; typing replaces it whole,
 * Backspace deletes it whole, and Tab or Enter goes on to the next one;
 * Enter never runs a command that still holds one (in a shell, `<file>.html`
 * reads as redirections: it would create an empty `.html`). Once every one is
 * filled, Tab is the shell's completion again and Enter runs the command.
 *
 * The session follows the line exactly while only text, Backspace, Tab and
 * Enter are typed: Shelly set the line itself and sees every key since. Any
 * other key (an arrow, Ctrl+A, Esc, Ctrl+C) ends the session, and that key
 * and all after it go to the shell as typed. Pure logic: Shelly carries out
 * the steps.
 */

/** A placeholder's place on the line, as string indices: `<` at `start`, `>` just before `end`. */
export interface Slot {
  readonly start: number;
  readonly end: number;
}

export type PlaceholderStep =
  /** Keys for the shell, as typed. */
  | { readonly type: 'forward'; readonly data: string }
  /** Set the shell's line to `line`, cursor at `cursor` (a string index). */
  | { readonly type: 'set'; readonly line: string; readonly cursor: number }
  /** Enter was held: say what still needs filling in. */
  | { readonly type: 'notice'; readonly text: string };

/** `<file>`, `<branch-name>`, `<new name>`: a name of words, at most 40 characters. */
const PLACEHOLDER = /<([A-Za-z][A-Za-z0-9]*(?:[-_. ][A-Za-z0-9]+)*)>/g;
const MAX_NAME = 40;

/** Inside quotes, these are more likely markup than a placeholder (`sed 's/<b>//g'`). */
const HTML_TAGS = new Set([
  'a', 'b', 'i', 'p', 'u', 's', 'em', 'br', 'hr', 'li', 'ol', 'ul', 'td', 'th', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'div', 'span', 'html', 'head', 'body', 'title', 'table', 'strong', 'code', 'pre', 'img', 'script', 'style', 'meta',
  'link', 'form', 'button', 'section', 'article', 'nav', 'header', 'footer', 'main', 'label', 'select', 'option',
  'textarea', 'svg', 'path', 'xml',
]);

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';
const ENTER = '\r';
const TAB = '\t';
const BACKSPACE = /^[\u007f\b]$/;

/** Where each quote is open, by index: what is between `'…'` or `"…"`. */
const quotedAt = (line: string): boolean[] => {
  const quoted: boolean[] = [];
  let quote: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const character = line[index]!;
    quoted[index] = quote !== undefined;
    if (character === '\\' && quote !== '\'') {
      // Escapes the next character, outside quotes and inside double quotes alike.
      quoted[++index] = quote !== undefined;
    } else if (quote === undefined && (character === '\'' || character === '"')) {
      quote = character;
    } else if (character === quote) {
      quote = undefined;
    }
  }
  return quoted;
};

/** The placeholders in a one-line command, in order. */
export const findPlaceholders = (line: string): Slot[] => {
  if (line.includes('\n')) {
    return [];
  }
  const quoted = quotedAt(line);
  const slots: Slot[] = [];
  for (const match of line.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    const start = match.index;
    const end = start + match[0].length;
    // `<<`: a heredoc. Redirections written without spaces (`sort <in>out`) read as a placeholder
    // too; they are rare in a generated command, `<name>_bak` and `<dir>2` are not, and Enter's
    // notice says how to run such a line as it is.
    if (name.length > MAX_NAME || line[start - 1] === '<' || (quoted[start] && HTML_TAGS.has(name.toLowerCase()))) {
      continue;
    }
    slots.push({ start, end });
  }
  return slots;
};

/** An escape sequence, matched where it starts (sticky: no copy of the rest per key). */
const ESCAPE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|O.|.)?/suy;

/** Keys one at a time: a bracketed paste whole, an escape sequence whole, else one code point. */
const keys = (data: string): string[] => {
  const result: string[] = [];
  let index = 0;
  while (index < data.length) {
    if (data.startsWith(PASTE_START, index)) {
      const end = data.indexOf(PASTE_END, index);
      const stop = end < 0 ? data.length : end + PASTE_END.length;
      result.push(data.slice(index, stop));
      index = stop;
      continue;
    }
    ESCAPE.lastIndex = index;
    const escape = ESCAPE.exec(data);
    const key = escape?.[0] ?? String.fromCodePoint(data.codePointAt(index)!);
    result.push(key);
    index += key.length;
  }
  return result;
};

/** Printable text: what a key inserts, or undefined if it does more than insert. */
const textOf = (key: string): string | undefined => {
  if (key.startsWith(PASTE_START)) {
    const text = key.slice(PASTE_START.length, key.endsWith(PASTE_END) ? -PASTE_END.length : undefined);
    return /[\u0000-\u001f\u007f-\u009f]/.test(text) ? undefined : text;
  }
  return /^[^\u0000-\u001f\u007f-\u009f]+$/u.test(key) ? key : undefined;
};

export class PlaceholderSession {
  private line: string;
  private cursor: number;
  /** Placeholders still as placed, in order. */
  private slots: Slot[];
  /** The slot the cursor is at the end of, with nothing typed there yet. */
  private active: Slot | undefined;
  private done = false;

  /** `line` was just placed with `slots` (from findPlaceholders, at least one). */
  constructor(line: string, slots: readonly Slot[]) {
    this.line = line;
    this.slots = [...slots];
    this.active = this.slots[0];
    this.cursor = this.active?.end ?? line.length;
  }

  /** Where the cursor goes when the line is placed. */
  get initialCursor(): number {
    return this.slots[0]?.end ?? this.line.length;
  }

  /** The session has ended: keys go to the shell as typed. */
  get ended(): boolean {
    return this.done;
  }

  /** The line as the session knows it, for tests. */
  get state(): { readonly line: string; readonly cursor: number } {
    return { line: this.line, cursor: this.cursor };
  }

  /** Stop following the line: keys go to the shell as typed from now on. */
  end(): void {
    this.done = true;
  }

  /** What typing `data` does to the line. Once ended, everything is forwarded. */
  input(data: string): PlaceholderStep[] {
    if (this.done) {
      return data ? [{ type: 'forward', data }] : [];
    }
    const steps: PlaceholderStep[] = [];
    const forward = (text: string): void => {
      const last = steps.at(-1);
      if (last?.type === 'forward') {
        steps[steps.length - 1] = { type: 'forward', data: last.data + text };
      } else {
        steps.push({ type: 'forward', data: text });
      }
    };
    const all = keys(data);
    for (let index = 0; index < all.length; index++) {
      const key = all[index]!;
      const text = textOf(key);
      if (text !== undefined) {
        if (this.active) {
          steps.push(this.replace(this.active, text));
        } else {
          this.insert(text);
          forward(key);
        }
      } else if (BACKSPACE.test(key)) {
        const at = this.active ?? this.slots.find((slot) => slot.end === this.cursor);
        if (at) {
          steps.push(this.replace(at, ''));
        } else if (this.cursor > 0 && this.lastCharacterIsSimple()) {
          this.deleteBefore();
          forward(key);
        } else if (this.cursor > 0) {
          // Shells differ in what one Backspace removes from a character of several code points
          // (an emoji sequence, a combining accent): the session can no longer be sure of the line.
          this.done = true;
          forward(all.slice(index).join(''));
          break;
        }
      } else if (key === ENTER && this.slots.length > 0) {
        const next = this.next();
        if (next && next !== this.active) {
          steps.push(this.moveTo(next));
        } else {
          steps.push({ type: 'notice', text: `Fill in ${this.nameOf(this.active ?? this.slots[0]!)} first · an arrow key, then Enter, runs it as it is` });
        }
      } else if (key === TAB && this.slots.length > 0) {
        // Not completion while a placeholder is unfilled: the next one, as Enter does (the only one
        // left, with the cursor already there: nothing to do).
        const next = this.next();
        if (next && next !== this.active) {
          steps.push(this.moveTo(next));
        }
      } else {
        // A key the session does not follow: this one and the rest are the shell's.
        this.done = true;
        forward(all.slice(index).join(''));
        break;
      }
      if (this.slots.length === 0 && !this.done) {
        // Nothing left to fill: the line is the user's.
        this.done = true;
        forward(all.slice(index + 1).join(''));
        break;
      }
    }
    return steps.filter((step) => step.type !== 'forward' || step.data !== '');
  }

  private nameOf(slot: Slot): string {
    return this.line.slice(slot.start, slot.end);
  }

  /** The next placeholder after the cursor, else the first. */
  private next(): Slot | undefined {
    return this.slots.find((slot) => slot.start >= this.cursor) ?? this.slots[0];
  }

  private moveTo(slot: Slot): PlaceholderStep {
    this.active = slot;
    this.cursor = slot.end;
    return { type: 'set', line: this.line, cursor: this.cursor };
  }

  /** Put `text` where `slot` is, cursor after it. */
  private replace(slot: Slot, text: string): PlaceholderStep {
    const shift = text.length - (slot.end - slot.start);
    this.line = this.line.slice(0, slot.start) + text + this.line.slice(slot.end);
    this.cursor = slot.start + text.length;
    this.slots = this.slots
      .filter((other) => other !== slot)
      .map((other) => (other.start > slot.start ? { start: other.start + shift, end: other.end + shift } : other));
    this.active = undefined;
    return { type: 'set', line: this.line, cursor: this.cursor };
  }

  private insert(text: string): void {
    this.line = this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor);
    this.shiftAfter(this.cursor, text.length);
    this.cursor += text.length;
  }

  /** The character before the cursor is one code point, as one Backspace removes it in every shell. */
  private lastCharacterIsSimple(): boolean {
    const before = this.line.slice(0, this.cursor);
    const last = Array.from(graphemes.segment(before)).at(-1)?.segment ?? '';
    return Array.from(last).length === 1;
  }

  private deleteBefore(): void {
    const before = Array.from(this.line.slice(0, this.cursor));
    const removed = before.pop()!.length;
    this.line = before.join('') + this.line.slice(this.cursor);
    this.cursor -= removed;
    this.shiftAfter(this.cursor, -removed);
  }

  /** Slots at or after `from` move by `by`, as text is added or removed before them (never with one active). */
  private shiftAfter(from: number, by: number): void {
    this.slots = this.slots.map((slot) => (slot.start >= from ? { start: slot.start + by, end: slot.end + by } : slot));
  }
}
