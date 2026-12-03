import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { isOlderCode, readCodeStamp } from './code-id.js';

const root = mkdtempSync(join(tmpdir(), 'shelly-code-id-'));
after(() => rmSync(root, { recursive: true, force: true }));

const at = (path: string, ms: number): void => utimesSync(path, new Date(ms), new Date(ms));

describe('readCodeStamp', () => {
  it('is the newest change to a code file, not to tests or other files', () => {
    mkdirSync(join(root, 'daemon'));
    writeFileSync(join(root, 'daemon', 'main.ts'), 'export {}\n');
    writeFileSync(join(root, 'index.js'), 'export {}\n');
    at(join(root, 'daemon', 'main.ts'), 1_000_000);
    at(join(root, 'index.js'), 2_000_000);
    assert.deepEqual(readCodeStamp(root), { root, newest: 2_000_000 });

    writeFileSync(join(root, 'daemon', 'main.test.ts'), 'test\n');
    writeFileSync(join(root, 'README.md'), 'notes\n');
    assert.equal(readCodeStamp(root).newest, 2_000_000, 'tests and notes are not code');

    at(join(root, 'daemon', 'main.ts'), 3_000_000);
    assert.equal(readCodeStamp(root).newest, 3_000_000);
  });

  it('is 0 for a folder it cannot read', () => {
    assert.equal(readCodeStamp(join(root, 'missing')).newest, 0);
  });
});

describe('isOlderCode', () => {
  const client = { root: '/shelly/src', newest: 2000 };

  it('only a daemon from the same folder with older code', () => {
    assert.equal(isOlderCode({ codeRoot: '/shelly/src', codeTime: 1000 }, client), true);
    assert.equal(isOlderCode({ codeRoot: '/shelly/src', codeTime: 2000 }, client), false, 'the same code');
    assert.equal(isOlderCode({ codeRoot: '/shelly/src', codeTime: 3000 }, client), false, 'newer: never replaced by an older client');
  });

  it('never one from another install, whatever its code', () => {
    assert.equal(isOlderCode({ codeRoot: '/usr/lib/shelly/dist', codeTime: 1000 }, client), false);
    assert.equal(isOlderCode({ codeRoot: '/usr/lib/shelly/dist', codeTime: 1000 }, { root: '/usr/lib/shelly/dist', newest: 500 }), false);
  });

  it('never one that could not read its code, nor when the client cannot read its own', () => {
    assert.equal(isOlderCode({ codeRoot: '/shelly/src', codeTime: 0 }, client), false);
    assert.equal(isOlderCode({ codeRoot: '/shelly/src', codeTime: 1000 }, { root: '/shelly/src', newest: 0 }), false);
    assert.equal(isOlderCode({}, { root: '/shelly/src', newest: 0 }), false);
  });

  it('a daemon from before stamps counts as older', () => {
    assert.equal(isOlderCode({}, client), true);
  });
});
