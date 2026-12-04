import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, it } from 'node:test';
import { lastPromptRow, startShelly, type ShellyHarness } from './harness.js';
import { writeFakeClaude } from './stack.js';

/*
 * The rewrite hotkey (Ctrl+]) in Shelly, end to end: at the prompt it takes
 * the half-typed line into Shelly's fast-mode input, and puts it back
 * afterwards unless a command takes its place; anywhere else it reaches the
 * program untouched. Fast mode answers through the fake `claude`
 * (test/fixtures/fake-claude.mjs). Add shells with SHELLY_E2E_SHELLS
 * (colon-separated paths).
 */

const HOTKEY = '\u001d';
const LEFT = '\u001b[D';
const ESCAPE = '\u001b';

const STARTUP_FILES: Record<string, Record<string, string>> = {
  zsh: { '.zshrc': "PS1='$ '\n" },
  bash: { '.bashrc': "PS1='$ '\n" },
  fish: {
    '.config/fish/config.fish': "function fish_prompt; echo -n '$ '; end\nfunction fish_greeting; end\nset -g fish_autosuggestion_enabled 0\n",
  },
};

/**
 * Ctrl+T runs a widget that keeps the shell busy for longer than Shelly
 * waits for a capture, without starting a program (which would own the
 * terminal, so Shelly would leave Ctrl+] alone).
 */
const SLOW_KEY: Record<string, string> = {
  zsh: 'slow() { zmodload zsh/zselect; zselect -t 150; }\nzle -N slow\nbindkey "^T" slow\n',
  bash: 'slow() { local end=$(( ${EPOCHREALTIME/./} + 1500000 )); while (( ${EPOCHREALTIME/./} < end )); do :; done; }\nbind -x \'"\\C-t": slow\'\n',
};

const NOTICE = "Shelly couldn't read the line you were typing";
/** bash 3.2 can never hand its line over. */
const NEEDS_BASH_4 = 'Ctrl+] needs bash 4+ (brew install bash); __ on an empty line opens fast mode.';

/** The input, open in place of the line, on a prompt's or a continuation line's row. */
const inputOpen = (rows: string[]): boolean => rows.some((row) => /__(?:\s|$)/.test(row));

interface StayingEnter {
  readonly name: string;
  readonly shells: readonly string[];
  /** Appended to the shell's startup file. */
  readonly startup?: Partial<Record<string, string>>;
  /** Typed before the Enter, each with what the screen shows once the shell has it. */
  readonly before: readonly { readonly keys: string; readonly shown: (rows: string[]) => boolean }[];
  /** The prompt's row once the shell has taken the Enter (and again once Escape puts the line back). */
  readonly lineAfter: (row: string) => boolean;
  /** The Enter, when not `\r`. */
  readonly enter?: Partial<Record<string, string>>;
  /** Typed after the hotkey round trip; and what shows the line still works. */
  readonly finish: string;
  readonly finished: (rows: string[]) => boolean;
}

/** A history search for `found` under way: zsh, bash, fish. */
const SEARCHING = /^(?:bck-i-search: found|\(reverse-i-search\)`found'|search: found)/;

/**
 * Enters that leave the shell at the same prompt, with no command run and no
 * new prompt drawn, so no marker says so.
 */
const STAYING_ENTERS: readonly StayingEnter[] = [
  {
    name: 'an open quote, which asks for a continuation line',
    shells: ['zsh', 'bash', 'fish'],
    before: [{ keys: "echo 'a", shown: (rows) => promptRow(rows) === "$ echo 'a" }],
    lineAfter: (row) => row === "$ echo 'a",
    finish: "b'\r",
    finished: (rows) => rows.includes('a') && rows.includes('b'),
  },
  {
    name: 'accepting a completion from the selection menu',
    shells: ['zsh'],
    startup: {
      zsh: ": > menu-one; : > menu-two\nzmodload zsh/complist\nautoload -Uz compinit && compinit -u\nzstyle ':completion:*' menu select\n",
    },
    before: [
      { keys: 'echo ./menu-', shown: (rows) => promptRow(rows) === '$ echo ./menu-' },
      { keys: '\t', shown: (rows) => rows.some((row) => row.includes('menu-two')) },
      { keys: '\t', shown: (rows) => /^\$ echo \.\/menu-(one|two)/.test(promptRow(rows)) },
    ],
    finish: '\r',
    lineAfter: (row) => /^\$ echo \.\/menu-(one|two)/.test(row),
    finished: (rows) => rows.some((row) => /^\.\/menu-(one|two)$/.test(row)),
  },
  {
    name: 'accepting a history search',
    shells: ['zsh', 'bash', 'fish'],
    // zsh runs the line on Enter unless the user binds it to accept the search.
    startup: { zsh: "bindkey -M isearch '^M' accept-search\n" },
    before: [
      { keys: 'echo found\r', shown: (rows) => rows.includes('found') && promptRow(rows) === '$' },
      { keys: '\u0012found', shown: (rows) => rows.some((row) => SEARCHING.test(row)) },
    ],
    lineAfter: (row) => row === '$ echo found',
    // readline ends a search on Ctrl+J without running the line; then to
    // the end of it, as bash 3.2 opens the input where the cursor is.
    enter: { bash: '\n\u0005' },
    finish: '\r',
    finished: (rows) => rows.filter((row) => row === 'found').length === 2,
  },
];
const shells = ['/bin/zsh', '/bin/bash', ...(process.env.SHELLY_E2E_SHELLS?.split(':').filter(Boolean) ?? [])]
  .filter((shell) => existsSync(shell) && basename(shell) in STARTUP_FILES);

const bashVersion = (shell: string): number =>
  Number(execFileSync(shell, ['-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'], { encoding: 'utf8' }).trim());

const promptRow = (rows: string[]): string => rows[lastPromptRow(rows)]?.trimEnd() ?? '';

/** The screen's width in these tests. */
const COLS = 100;
/** Two rows on screen, after the `$ ` prompt. */
const WRAPPED = `echo ${'abcdefghij'.repeat(12)}`;

/** Lines bash 3.2 keeps, with how many times the cursor goes left from the end. */
const KEPT_LINES: readonly { readonly name: string; readonly line: string; readonly left: number }[] = [
  { name: 'at the start', line: 'echo half', left: 'echo half'.length },
  { name: 'in the middle', line: 'echo half', left: 2 },
  { name: 'at the end', line: 'echo half', left: 0 },
  { name: 'on the first row of a wrapped line', line: WRAPPED, left: 40 },
  { name: 'on the second row of a wrapped line', line: WRAPPED, left: 10 },
  { name: 'near the end of a line that fills its row', line: `echo ${'x'.repeat(COLS - 7)}`, left: 3 },
];

/** The rows from the last prompt down, joined: a wrapped line in one piece. */
const promptLine = (rows: string[]): string => {
  const prompt = lastPromptRow(rows);
  return prompt === -1 ? '' : rows.slice(prompt).filter((row) => row !== '').join('');
};

/** Where the cursor is with `left` characters of `line` after it: rows below the prompt's, and 1-based column. */
const cursorInLine = (line: string, left: number): { row: number; col: number } => {
  const offset = '$ '.length + line.length - left;
  return { row: Math.floor(offset / COLS), col: (offset % COLS) + 1 };
};

const rowsOf = (text: string): string[] => text.match(new RegExp(`.{1,${COLS}}`, 'g')) ?? [];

/**
 * `line`, an `echo`, ran as it was: the line, then what it echoed, then a
 * new prompt. Blank rows aside: bash 3.2 leaves one after a line that fills
 * its last row exactly, with or without Shelly.
 */
const ranExactly = (rows: string[], line: string): boolean => {
  const prompt = lastPromptRow(rows);
  const expected = [...rowsOf(`$ ${line}`), ...rowsOf(line.slice('echo '.length))];
  const shown = rows.slice(0, prompt).filter((row) => row !== '').slice(-expected.length);
  return rows[prompt] === '$' && shown.join('\n') === expected.join('\n');
};

/** Wait for the whole of `line` on the last prompt, nothing after it, and the cursor at `cursorAt` in it. */
const waitForLine = async (
  session: ShellyHarness,
  line: string,
  cursorAt: { row: number; col: number },
  description: string,
  also: (rows: string[]) => boolean = () => true,
): Promise<string[]> => {
  const deadline = Date.now() + 5000;
  for (;;) {
    const rows = await session.screen();
    const cursor = await session.cursor();
    const at = { row: cursor.row - 1 - lastPromptRow(rows), col: cursor.col };
    if (promptLine(rows) === `$ ${line}` && also(rows) && at.row === cursorAt.row && at.col === cursorAt.col) {
      return rows;
    }
    if (Date.now() > deadline) {
      assert.fail(`Timed out waiting for ${description}: cursor at ${JSON.stringify(at)} in the line, `
        + `wanted ${JSON.stringify(cursorAt)}. Screen:\n${rows.join('\n')}`);
    }
    await sleep(50);
  }
};

for (const shell of shells) {
  const kind = basename(shell);
  const canCapture = kind !== 'bash' || bashVersion(shell) >= 4;

  describe(`the rewrite hotkey in ${shell}`, { timeout: 60_000 }, () => {
    let shelly: ShellyHarness | undefined;
    let home: string | undefined;
    /** Shelly's TMPDIR, where the line file's directory goes. */
    let temp: string | undefined;

    /** `extra` is appended to the shell's startup file. */
    const start = async (extra = ''): Promise<ShellyHarness> => {
      home = mkdtempSync(join(tmpdir(), 'shelly-rewrite-'));
      temp = mkdtempSync(join(tmpdir(), 'shelly-rewrite-tmp-'));
      for (const [file, content] of Object.entries(STARTUP_FILES[kind] ?? {})) {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), content + extra);
      }
      writeFakeClaude(join(home, 'test-bin'));
      const env = { TMPDIR: temp, PATH: `${join(home, 'test-bin')}:${process.env.PATH ?? '/usr/bin:/bin'}` };
      // Claude Code on for fast mode: `claude` is the fake one in test-bin.
      shelly = await startShelly({ cols: 100, rows: 20, shell, home, env, config: { agents: { opencode: { enabled: false } } } });
      // fish asks the terminal a few things before it reads keys.
      await sleep(300);
      return shelly;
    };

    const lineDirs = (): string[] => readdirSync(temp ?? '').filter((name) => name.startsWith('shelly-'));

    afterEach(async () => {
      await shelly?.close();
      shelly = undefined;
      for (const dir of [home, temp]) {
        if (dir) {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    });

    if (canCapture) {
      it('keeps a line the shell is too busy to hand over, and says so', { skip: !(kind in SLOW_KEY) && 'no in-shell way to stay busy' }, async () => {
        const session = await start(SLOW_KEY[kind]);
        await session.type('echo half');
        await session.waitFor((rows) => promptRow(rows) === '$ echo half', 'the typed line');
        await session.type(`\u0014${HOTKEY}`);
        const screen = await session.waitFor(
          (rows) => rows.some((row) => row.includes(NOTICE)) && promptRow(rows) === '$ echo half',
          'the notice, and the line back once the shell caught up',
        );
        assert.ok(!screen.some((row) => row.startsWith('$ __')), 'the input did not open');
        await session.type('\r');
        await session.waitFor((rows) => rows.includes('half'), 'the command to run');
      });

      if (kind === 'zsh') {
        it('leaves a line too long to hand over where it is, and says so', async () => {
          // On the line at the first prompt; over the hooks' limit once encoded.
          const session = await start(`print -z "true $(printf '%%%.0s' {1..20001})"\n`);
          await session.waitFor((rows) => rows.some((row) => row.includes('%%%%%%%%')), 'the long line');
          await session.type(HOTKEY);
          // zsh shows it below the line, which then scrolls it off a screen this small.
          for (let attempt = 0; attempt < 50 && !session.raw().includes(NOTICE); attempt++) {
            await sleep(100);
          }
          assert.ok(session.raw().includes(NOTICE), 'the notice');
          assert.ok(!session.raw().includes('Ask Shelly anything'), 'the input did not open');
          await session.type('\r');
          await session.type('fc -ln -1 | cut -c1-12\r');
          await session.waitFor((rows) => rows.includes('true %%%%%%%'), 'the long line to have run as it was');
        });
      }

      it('takes the half-typed line into the input, and puts it back on Escape', async () => {
        const session = await start();
        await session.type(`echo half${LEFT}${LEFT}`);
        await session.waitFor((rows) => promptRow(rows) === '$ echo half', 'the typed line');

        await session.type(HOTKEY);
        await session.waitFor(
          (rows) => promptRow(rows).startsWith('$ __') && rows.some((row) => row.includes('rewriting: echo half'))
            && !rows.some((row) => row.startsWith('$ echo half')),
          'the input, in place of the line',
        );

        await session.type(ESCAPE);
        await session.waitFor((rows) => promptRow(rows) === '$ echo half', 'the line put back');
        // With the cursor where it was.
        await session.type('X');
        await session.waitFor((rows) => promptRow(rows) === '$ echo haXlf', 'typing mid-line');
        await session.type('\r');
        await session.waitFor((rows) => rows.includes('haXlf'), 'the command to run');

        const [dir] = lineDirs();
        assert.ok(dir, 'the line file has a private directory');
        assert.equal(statSync(join(temp ?? '', dir)).mode & 0o777, 0o700);
        assert.deepEqual(readdirSync(join(temp ?? '', dir)), [], 'and nothing is left in it');
        await session.close();
        assert.deepEqual(lineDirs(), [], 'which goes when Shelly does');
      });

      it('puts the line back on a fresh prompt after a submitted request', async () => {
        const session = await start();
        await session.type('echo half');
        await session.waitFor((rows) => promptRow(rows) === '$ echo half', 'the typed line');
        await session.type(HOTKEY);
        await session.waitFor((rows) => promptRow(rows).startsWith('$ __'), 'the input');
        await session.type('reply: # Loud enough already.\r');
        const screen = await session.waitFor(
          (rows) => rows.some((row) => row.startsWith('$ __ reply: # Loud enough already.')) && promptRow(rows) === '$ echo half',
          'the request, its answer and the line on a new prompt',
          { timeoutMs: 20_000 },
        );
        const echo = screen.findIndex((row) => row.startsWith('$ __ reply:'));
        assert.equal(screen[echo + 1]?.trim(), 'Loud enough already.');
        assert.equal(lastPromptRow(screen), echo + 2, 'the prompt right below the answer');
        assert.ok(!screen.includes('half'), 'the line did not run');
        await session.type('\r');
        await session.waitFor((rows) => rows.includes('half'), 'the command to run');
      });

      it('puts the command it writes on the line in place of the old one, unexecuted', async () => {
        const session = await start();
        await session.type('echo half');
        await session.waitFor((rows) => promptRow(rows) === '$ echo half', 'the typed line');
        await session.type(HOTKEY);
        await session.waitFor((rows) => promptRow(rows).startsWith('$ __'), 'the input');
        await session.type('make it louder\r');
        const screen = await session.waitFor(
          (rows) => /^\$ echo pid=\d+ turn=1$/.test(promptRow(rows)),
          'the new command on the line',
          { timeoutMs: 20_000 },
        );
        assert.ok(!screen.some((row) => row.includes('__') || row.includes('rewriting')), 'the input left no trace');
        assert.ok(!screen.some((row) => /^pid=/.test(row)), 'nothing ran');
      });
    } else {
      // There is nothing to rewrite without the line (fast mode would never
      // see it), so the input does not open: Shelly says why below the line,
      // which stays exactly as it was, and the next key erases the notice.
      for (const { name, line, left } of KEPT_LINES) {
        it(`says it needs bash 4, leaving the line as it was with the cursor ${name}`, async () => {
          const session = await start();
          await session.type(line + LEFT.repeat(left));
          await waitForLine(session, line, cursorInLine(line, left), 'the typed line');
          const typedAt = await session.cursor();

          await session.type(HOTKEY);
          const screen = await session.waitFor((rows) => rows.includes(NEEDS_BASH_4), 'the notice');
          const prompt = lastPromptRow(screen);
          const lineRows = rowsOf(`$ ${line}`);
          assert.deepEqual(screen.slice(prompt, prompt + lineRows.length), lineRows, 'the whole line, as it was');
          const below = screen.slice(prompt + lineRows.length);
          assert.deepEqual(below.filter((row) => row !== ''), [NEEDS_BASH_4], 'and only the notice below it');
          // A line that ends right at the margin leaves readline's cursor on the next row.
          assert.ok(below.indexOf(NEEDS_BASH_4) <= 1, 'right below it');
          await sleep(200);
          assert.deepEqual(await session.cursor(), typedAt, 'the cursor where it was');
          assert.ok(!session.raw().includes('Describe a command'), 'the input did not open');

          await session.type('\r');
          await session.waitFor((rows) => ranExactly(rows, line) && !rows.includes(NEEDS_BASH_4), 'exactly the line, run, and the notice gone');
        });
      }

      it('erases the notice before anything the shell prints of its own meanwhile', async () => {
        // set -b: bash reports a finished job at once, below the line, and redraws it.
        const session = await start('set -b\n');
        await session.type('sleep 2 &\r');
        await session.waitFor((rows) => rows.some((row) => /^\[1\] \d+$/.test(row)) && promptRow(rows) === '$', 'the job started');
        await session.type(`echo half${LEFT}${LEFT}`);
        await waitForLine(session, 'echo half', cursorInLine('echo half', 2), 'the typed line');
        await session.type(HOTKEY);
        await session.waitFor((rows) => rows.includes(NEEDS_BASH_4), 'the notice');
        await session.waitFor(
          (rows) => rows.some((row) => /Done\s+sleep 2/.test(row)) && !rows.includes(NEEDS_BASH_4),
          "the job's report, with no notice left behind",
          { timeoutMs: 5000 },
        );
        await session.type('X\r');
        await session.waitFor((rows) => rows.includes('haXlf'), 'the line, run as it was with the key typed');
      });

      it('erases the notice at the next key, which the line gets where the cursor was', async () => {
        const session = await start();
        await session.type(`echo half${LEFT}${LEFT}`);
        await waitForLine(session, 'echo half', cursorInLine('echo half', 2), 'the typed line');
        await session.type(HOTKEY);
        await session.waitFor((rows) => rows.includes(NEEDS_BASH_4), 'the notice');
        await session.type('X');
        await session.waitFor((rows) => !rows.includes(NEEDS_BASH_4) && promptLine(rows) === '$ echo haXlf', 'typing mid-line, the notice gone');
      });
    }

    for (const enter of STAYING_ENTERS.filter((candidate) => candidate.shells.includes(kind))) {
      it(`works again after ${enter.name}`, async () => {
        const session = await start(enter.startup?.[kind]);
        for (const step of enter.before) {
          await session.type(step.keys);
          await session.waitFor(step.shown, JSON.stringify(step.keys));
        }
        // The shell takes the Enter and runs nothing. Ctrl+] with it, in the
        // same read (as when typed fast): Shelly holds it until the shell has
        // shown what the Enter did, however slowly its output comes.
        await session.driver.type(`${enter.enter?.[kind] ?? '\r'}${HOTKEY}`, { perCharDelayMs: 0 });
        if (canCapture) {
          const opened = await session.waitFor(inputOpen, 'the input');
          assert.ok(!opened.some((row) => SEARCHING.test(row)), 'the search was over first');
          await session.type(ESCAPE);
          await session.waitFor((rows) => !inputOpen(rows) && enter.lineAfter(promptRow(rows)), 'the line put back');
        } else {
          await session.waitFor((rows) => rows.includes(NEEDS_BASH_4) && enter.lineAfter(promptRow(rows)), 'the notice, and the line');
        }
        await session.type(enter.finish);
        await session.waitFor(enter.finished, 'the line to run as it was');
      });
    }

    it('passes through to a program running in the shell', async () => {
      const session = await start();
      await session.type('cat\r');
      await sleep(300);
      await session.type(`${HOTKEY}x\r`);
      await session.waitFor((rows) => rows.includes('^]x'), 'cat to receive the key');
      await session.type('\u0004');
      await session.waitFor((rows) => promptRow(rows) === '$', 'the prompt after cat');
    });

    it('passes through to a program started by the Enter just before it', async () => {
      const session = await start();
      // Held until the shell says it ran a command, then the command's.
      await session.type(`cat\r${HOTKEY}y\r`);
      await session.driver.waitFor(() => session.raw().includes('\u001dy'), 'cat to receive the key and write it back');
      await session.type('\u0004');
      await session.waitFor((rows) => promptRow(rows) === '$', 'the prompt after cat');
    });
  });
}
