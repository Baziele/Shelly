import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readUiSettings } from './ui-settings.js';

describe('UI settings', () => {
  it('reads ui.diffLayout from the config, and auto for anything else', () => {
    const home = mkdtempSync(join(tmpdir(), 'shelly-ui-settings-'));
    try {
      const config = (value: unknown): void => writeFileSync(join(home, 'config.json'), typeof value === 'string' ? value : JSON.stringify(value));
      assert.deepEqual(readUiSettings(home), { diffLayout: 'auto', mouse: false }, 'no config');
      config({ ui: { diffLayout: 'split' } });
      assert.deepEqual(readUiSettings(home), { diffLayout: 'split', mouse: false });
      config({ defaultAgent: 'claude', ui: { diffLayout: 'unified', later: true } });
      assert.deepEqual(readUiSettings(home), { diffLayout: 'unified', mouse: false });
      for (const value of [{ ui: { diffLayout: 'sideways' } }, { ui: 'split' }, { ui: null }, [], 'not json', 'null']) {
        config(value);
        assert.deepEqual(readUiSettings(home), { diffLayout: 'auto', mouse: false }, JSON.stringify(value));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads ui.mouse: on only when it is true', () => {
    const home = mkdtempSync(join(tmpdir(), 'shelly-ui-settings-mouse-'));
    try {
      const config = (value: unknown): void => writeFileSync(join(home, 'config.json'), JSON.stringify(value));
      config({ ui: { mouse: true } });
      assert.deepEqual(readUiSettings(home), { diffLayout: 'auto', mouse: true });
      config({ ui: { diffLayout: 'split', mouse: true } });
      assert.deepEqual(readUiSettings(home), { diffLayout: 'split', mouse: true });
      for (const mouse of [false, 'true', 1, null, {}]) {
        config({ ui: { mouse } });
        assert.equal(readUiSettings(home).mouse, false, JSON.stringify(mouse));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads nothing without a Shelly home, not a config.json in the current directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shelly-ui-settings-cwd-'));
    const before = process.cwd();
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ ui: { diffLayout: 'split' } }));
      process.chdir(dir);
      assert.deepEqual(readUiSettings(''), { diffLayout: 'auto', mouse: false });
    } finally {
      process.chdir(before);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
