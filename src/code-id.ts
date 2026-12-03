import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * A fingerprint of the code Shelly runs from: every file's path, size and
 * modification time under the folder this module is in (src/ under tsx,
 * dist/ when built). The version number stays the same between releases,
 * so it cannot tell a daemon still running yesterday's code from one
 * running what is on disk; this can. No Effect: the client uses it.
 */

/** The folder Shelly's code runs from. */
const CODE_ROOT = dirname(fileURLToPath(import.meta.url));

const isCode = (name: string): boolean => /\.(?:[cm]?[jt]s)$/.test(name) && !/\.test\.[cm]?[jt]s$/.test(name);

/** The fingerprint of the code under `root` as it is on disk now. Empty if it cannot be read. */
export const codeId = (root: string = CODE_ROOT): string => {
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
          walk(path);
        }
      } else if (entry.isFile() && isCode(entry.name)) {
        const stats = statSync(path);
        entries.push(`${relative(root, path)}\0${stats.size}\0${stats.mtimeMs}`);
      }
    }
  };
  try {
    walk(root);
  } catch {
    return '';
  }
  return createHash('sha256').update(entries.sort().join('\n')).digest('hex').slice(0, 16);
};
