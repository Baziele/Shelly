import { ansi } from '../../terminal/ansi.js';

/*
 * Mouse reports, for the `ui.mouse` setting: with reporting on (presses and
 * releases, SGR encoding), a click arrives as input, `ESC [ < b ; col ; row M`
 * (`m` for a release). They are never keys, and never text for the shell.
 */

export const MOUSE_ON = ansi.mouseOn;
export const MOUSE_OFF = ansi.mouseOff;

export interface MouseReport {
  /** The button code: 0 left, 1 middle, 2 right, 64/65 the wheel; plus 4/8/16 for Shift/Alt/Ctrl and 32 for motion. */
  readonly button: number;
  /** 1-based screen cell. */
  readonly col: number;
  readonly row: number;
  readonly release: boolean;
}

const REPORT = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;
/** A report cut off at the end of a read. */
const PARTIAL = /\u001b\[<[\d;]*$/;

/**
 * The mouse reports in `text`, and the rest of it in order. `tail` is the
 * start of a report cut off at the end, to put before the next read.
 */
export const takeMouseReports = (text: string): { readonly reports: MouseReport[]; readonly rest: string; readonly tail: string } => {
  const reports: MouseReport[] = [];
  let rest = text.replace(REPORT, (_, button: string, col: string, row: string, kind: string) => {
    reports.push({ button: Number(button), col: Number(col), row: Number(row), release: kind === 'm' });
    return '';
  });
  const partial = PARTIAL.exec(rest);
  const tail = partial ? partial[0] : '';
  if (partial) {
    rest = rest.slice(0, partial.index);
  }
  return { reports, rest, tail };
};

/** A press of the left button: not a release, the wheel, a drag or another button (modifier keys are fine). */
export const isLeftPress = (report: MouseReport): boolean => !report.release && (report.button & ~(4 | 8 | 16)) === 0;
