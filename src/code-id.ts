import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * When the code Shelly runs from last changed: the newest modification time
 * of its code files, under the folder this module is in (src/ under tsx,
 * dist/ when built). The version number stays the same between releases,
 * so it cannot tell a daemon still running yesterday's code from what a
 * pull just put on disk; this can, in order: a client replaces an idle
 * daemon only when it runs from the same folder and its code there is
 * newer (see DaemonClient), so two installs never replace each other's.
 * No Effect: the client uses it.
 */

export interface CodeStamp {
  /** The folder the code runs from. */
  readonly root: string;
  /** The newest modification time among its code files (ms); 0 if they cannot be read. */
  readonly newest: number;
}

/** The folder Shelly's code runs from. */
const CODE_ROOT = dirname(fileURLToPath(import.meta.url));

const isCode = (name: string): boolean => /\.(?:[cm]?[jt]s)$/.test(name) && !/\.test\.[cm]?[jt]s$/.test(name);

/** The code under `root` as it is on disk now. */
export const readCodeStamp = (root: string = CODE_ROOT): CodeStamp => {
  let newest = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
          walk(path);
        }
      } else if (entry.isFile() && isCode(entry.name)) {
        newest = Math.max(newest, statSync(path).mtimeMs);
      }
    }
  };
  try {
    walk(root);
  } catch {
    return { root, newest: 0 };
  }
  return { root, newest };
};

let startup: CodeStamp | undefined;

/**
 * This process's stamp, read once: the daemon takes it first thing at start
 * (src/index.ts), before loading the rest of its code; a client on its
 * first connection, and never again.
 */
export const startupCodeStamp = (): CodeStamp => (startup ??= readCodeStamp());

/**
 * Whether a daemon whose hello says `daemon` runs code older than `client`
 * from the same folder. One from before stamps (none in its hello) counts
 * as older; one that could not read its own code never does.
 */
export const isOlderCode = (daemon: { readonly codeRoot?: string; readonly codeTime?: number }, client: CodeStamp): boolean => {
  if (daemon.codeRoot === undefined || daemon.codeTime === undefined) {
    return client.newest > 0;
  }
  return daemon.codeRoot === client.root && daemon.codeTime > 0 && client.newest > daemon.codeTime;
};
