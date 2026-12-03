import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findPlaceholders, PlaceholderSession, type PlaceholderStep } from './placeholders.js';

const names = (line: string): string[] => findPlaceholders(line).map((slot) => line.slice(slot.start, slot.end));
const session = (line: string): PlaceholderSession => new PlaceholderSession(line, findPlaceholders(line));
/** The line with the cursor shown as `|`. */
const shown = (subject: PlaceholderSession): string => {
  const { line, cursor } = subject.state;
  return `${line.slice(0, cursor)}|${line.slice(cursor)}`;
};
const lastSet = (steps: PlaceholderStep[]) => steps.filter((step) => step.type === 'set').at(-1);

describe('findPlaceholders', () => {
  it('finds names in angle brackets, in order', () => {
    assert.deepEqual(names('open <file>.html'), ['<file>']);
    assert.deepEqual(names('cp <src> <dest-dir>'), ['<src>', '<dest-dir>']);
    assert.deepEqual(names('git commit -m "<message>"'), ['<message>']);
    assert.deepEqual(names('kill <process id>'), ['<process id>']);
  });

  it('leaves redirections, heredocs, process substitution and markup in quotes alone', () => {
    assert.deepEqual(names('sort < in.txt > out.txt'), []);
    assert.deepEqual(names('cp <name> <name>_bak && ls <dir>2'), ['<name>', '<name>', '<dir>']);
    // The trade-off: a redirection written without spaces reads as a placeholder (Enter's notice says how to run it).
    assert.deepEqual(names('sort <in>out'), ['<in>']);
    assert.deepEqual(names('scp <user>@<host>:<remote-path> .'), ['<user>', '<host>', '<remote-path>']);
    assert.deepEqual(names('cat <<EOF'), []);
    assert.deepEqual(names('diff <(ls a) <(ls b)'), []);
    assert.deepEqual(names('make 2>&1 | tee log'), []);
    assert.deepEqual(names(`sed 's/<b>//g' page.html`), []);
    assert.deepEqual(names('echo "<div>" > <file>'), ['<file>']);
    assert.deepEqual(names('ls <\n>'), []);
    assert.deepEqual(names('echo "a\\"<b>" <file>'), ['<file>'], 'an escaped quote does not end the string');
  });
});

describe('PlaceholderSession', () => {
  it('starts with the cursor at the end of the first placeholder', () => {
    const subject = session('open <file>.html');
    assert.equal(subject.initialCursor, 'open <file>'.length);
    assert.equal(shown(subject), 'open <file>|.html');
  });

  it('replaces the placeholder with the first key, then types as usual', () => {
    const subject = session('open <file>.html');
    assert.deepEqual(subject.input('i'), [{ type: 'set', line: 'open i.html', cursor: 6 }]);
    assert.equal(subject.ended, true, 'nothing left to fill');
    assert.deepEqual(subject.input('ndex'), [{ type: 'forward', data: 'ndex' }]);
  });

  it('replaces it with a pasted name in one go', () => {
    const subject = session('open <file>.html');
    assert.equal(lastSet(subject.input('\u001b[200~site/index\u001b[201~'))?.line, 'open site/index.html');
  });

  it('deletes the placeholder whole with Backspace', () => {
    const subject = session('cat <file> | wc -l');
    assert.deepEqual(subject.input('\u007f'), [{ type: 'set', line: 'cat  | wc -l', cursor: 4 }]);
  });

  it('goes to the next placeholder on Enter instead of running, and runs once all are filled', () => {
    const subject = session('cp <src> <dest>');
    const steps = subject.input('a.txt\r');
    assert.deepEqual(steps.at(-1), { type: 'set', line: 'cp a.txt <dest>', cursor: 15 });
    assert.equal(shown(subject), 'cp a.txt <dest>|');
    assert.deepEqual(subject.input('b'), [{ type: 'set', line: 'cp a.txt b', cursor: 10 }]);
    assert.deepEqual(subject.input('.txt\r'), [{ type: 'forward', data: '.txt\r' }]);
  });

  it('holds Enter with a notice while the only placeholder is still unfilled', () => {
    const subject = session('open <file>.html');
    const steps = subject.input('\r');
    assert.equal(steps.length, 1);
    assert.equal(steps[0]!.type, 'notice');
    assert.match((steps[0] as { text: string }).text, /<file>/);
    assert.equal(subject.ended, false);
  });

  it('goes to the next placeholder with Tab, as with Enter, also once typing in one; completion once all are filled', () => {
    const subject = session('cp <src> <dest>');
    assert.equal(lastSet(subject.input('\t'))?.cursor, 'cp <src> <dest>'.length);
    assert.equal(lastSet(subject.input('\t'))?.cursor, 'cp <src>'.length, 'wraps around');
    subject.input('a.t');
    assert.equal(lastSet(subject.input('\t'))?.cursor, 'cp a.t <dest>'.length, 'typing in <src>: Tab still goes on to <dest>');
    assert.equal(subject.ended, false);
    subject.input('b');
    assert.equal(subject.ended, true, 'all filled');
    assert.deepEqual(subject.input('\t'), [{ type: 'forward', data: '\t' }], 'Tab completes again');
  });

  it('follows the reported case: type into the first, Tab, then Enter, and nothing runs', () => {
    const subject = session('scp <user>@<host>:<remote-path> <local-path>');
    subject.input('b');
    subject.input('aziele');
    assert.equal(shown(subject), 'scp baziele|@<host>:<remote-path> <local-path>');
    subject.input('\t');
    assert.equal(shown(subject), 'scp baziele@<host>|:<remote-path> <local-path>');
    const steps = subject.input('\r');
    assert.ok(steps.every((step) => step.type !== 'forward'), 'the Enter did not reach the shell');
    assert.equal(shown(subject), 'scp baziele@<host>:<remote-path>| <local-path>');
  });

  it('ends on any other key, which goes to the shell with everything after it', () => {
    const subject = session('cp <src> <dest>');
    assert.deepEqual(subject.input('\u001b[Dxy'), [{ type: 'forward', data: '\u001b[Dxy' }]);
    assert.equal(subject.ended, true);
    assert.deepEqual(subject.input('\r'), [{ type: 'forward', data: '\r' }]);
  });

  it('follows typing and Backspace between placeholders, shifting the ones after', () => {
    const subject = session('cp <src> <dest>');
    subject.input('ab');
    subject.input('\u007f');
    assert.equal(shown(subject), 'cp a| <dest>');
    subject.input('\r');
    assert.equal(shown(subject), 'cp a <dest>|');
    assert.equal(lastSet(subject.input('z'))?.line, 'cp a z');
  });

  it('ends on Backspace after a character of several code points, which shells delete differently', () => {
    const subject = session('echo <word> <name>');
    subject.input('cafe\u0301');
    assert.deepEqual(subject.input('\u007f\r'), [{ type: 'forward', data: '\u007f\r' }]);
    assert.equal(subject.ended, true);
  });

  it('keeps wide characters whole', () => {
    const subject = session('echo <word> <name>');
    subject.input('日本');
    subject.input('\u007f');
    assert.equal(shown(subject), 'echo 日| <name>');
  });
});
