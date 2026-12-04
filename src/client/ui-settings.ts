import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDiffLayout, type DiffLayoutSetting } from '../ui/agent/diff-view.js';

/*
 * The `ui` section of $SHELLY_HOME/config.json: how this terminal draws
 * things. Read when a view is made, so a change applies from the next turn
 * without restarting anything. A missing file, a bad value or a key not
 * known yet reads as the default.
 *
 *   { "ui": { "diffLayout": "split" } }
 */

export interface UiSettings {
  /** How edits are laid out: `auto` (split when wide enough), `unified` or `split`. */
  readonly diffLayout: DiffLayoutSetting;
}

export const DEFAULT_UI_SETTINGS: UiSettings = { diffLayout: 'auto' };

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
  return { diffLayout: parseDiffLayout((ui as { diffLayout?: unknown }).diffLayout) };
};
