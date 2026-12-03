import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { codeId } from './code-id.js';

const root = mkdtempSync(join(tmpdir(), 'shelly-code-id-'));
after(() => rmSync(root, { recursive: true, force: true }));

describe('codeId', () => {
  it('changes when code changes, and not for tests or other files', () => {
    mkdirSync(join(root, 'daemon'));
    writeFileSync(join(root, 'daemon', 'main.ts'), 'export {}\n');
    writeFileSync(join(root, 'index.js'), 'export {}\n');
    const first = codeId(root);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(codeId(root), first, 'the same on disk: the same id');

    writeFileSync(join(root, 'daemon', 'main.test.ts'), 'test\n');
    writeFileSync(join(root, 'README.md'), 'notes\n');
    assert.equal(codeId(root), first, 'tests and notes are not code');

    writeFileSync(join(root, 'daemon', 'main.ts'), 'export const changed = 1;\n');
    const edited = codeId(root);
    assert.notEqual(edited, first);

    utimesSync(join(root, 'index.js'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    assert.notEqual(codeId(root), edited, 'a file touched (a checkout) counts too');
  });

  it('is empty for a folder it cannot read', () => {
    assert.equal(codeId(join(root, 'missing')), '');
  });
});
