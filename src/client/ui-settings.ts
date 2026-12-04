import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiffLayout, type DiffLayoutSetting } from '../ui/agent/diff-view.js';

/*
 * The `ui` section of $SHELLY_HOME/config.json: how this terminal draws
 * things. Read when a view is made, so a change applies from the next turn
 * without restarting anything. A missing file, a bad value or a key not
 * known yet reads as the default.
 *
 *   { "ui": { "diffLayout": "split", "mouse": true } }
 */

export interface UiSettings {
  /** How edits are laid out: `auto` (split when wide enough), `unified` or `split`. */
  readonly diffLayout: DiffLayoutSetting;
  /**
   * Click a row of a turn on screen (a bundle of tool calls, a thought, a
   * step) to open or close it. Off by default: while it is on, the terminal
   * reports the mouse to Shelly during a turn, so the mouse wheel cannot
   * scroll the terminal's history until the turn ends (or is sent to the
   * background with Esc).
   */
  readonly mouse: boolean;
}

export const DEFAULT_UI_SETTINGS: UiSettings = { diffLayout: 'auto', mouse: false };

/** The UI settings in `shellyHome`'s config. Never throws. */
export const readUiSettings = (shellyHome: string): UiSettings => {
  // No home: a relative `config.json` would be whatever the current directory holds.
  if (!shellyHome) {
    return DEFAULT_UI_SETTINGS;
  }
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(shellyHome, 'config.json'), 'utf8'));
  } catch {
    return DEFAULT_UI_SETTINGS;
  }
  const ui = (config as { ui?: unknown } | null)?.ui;
  if (ui === null || typeof ui !== 'object') {
    return DEFAULT_UI_SETTINGS;
  }
  const { diffLayout, mouse } = ui as { diffLayout?: unknown; mouse?: unknown };
  return { diffLayout: parseDiffLayout(diffLayout), mouse: mouse === true };
};
