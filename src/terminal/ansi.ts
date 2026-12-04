/** Escape sequences Shelly writes to the host terminal. Rows and columns are 1-based. */

const CSI = '\u001b[';

export const ansi = {
  cursorTo: (row: number, col: number): string => `${CSI}${row};${col}H`,
  eraseToLineEnd: `${CSI}K`,
  eraseLine: `${CSI}2K`,
  eraseDown: `${CSI}J`,
  /** DECAWM: whether text reaching the right edge wraps to the next row. */
  autowrapOff: `${CSI}?7l`,
  autowrapOn: `${CSI}?7h`,
  /** Up `rows` rows, staying in the column; stops at the top row. */
  cursorUp: (rows: number): string => `${CSI}${rows}A`,
  /** Down one row, staying in the column; stops at the bottom row (never scrolls). */
  cursorDown: `${CSI}B`,
  /**
   * IND: down one row, scrolling at the bottom, exactly as a line feed moves
   * (a line feed is IND in every VT100-style terminal). For rows that are
   * redrawn, not new lines of output: terminals and recorders that keep
   * history by line feeds (T3 Code's terminal replays its last 5,000) do
   * not count a repaint as lines of history.
   */
  index: '\u001bD',
  /** Right `cols` columns, staying on the row; stops at the right edge. */
  cursorForward: (cols: number): string => `${CSI}${cols}C`,
  hideCursor: `${CSI}?25l`,
  showCursor: `${CSI}?25h`,
  resetStyle: `${CSI}0m`,
  /** Synchronized output (mode 2026): the terminal presents everything between these at once. */
  beginSynchronizedUpdate: `${CSI}?2026h`,
  endSynchronizedUpdate: `${CSI}?2026l`,
  requestCursorPosition: `${CSI}6n`,
  /** Mouse reporting: presses and releases (1000), as SGR reports (1006), which every terminal Shelly targets sends. */
  mouseOn: `${CSI}?1000h${CSI}?1006h`,
  mouseOff: `${CSI}?1006l${CSI}?1000l`,
  /** DECXCPR: answered as CSI ? row ; col R, which no key sends (see cursor-report.ts). */
  requestDecCursorPosition: `${CSI}?6n`,
} as const;
