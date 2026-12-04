import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLeftPress, takeMouseReports } from './mouse.js';

describe('mouse reports', () => {
  it('takes SGR reports out of input, keeping the rest in order', () => {
    const { reports, rest, tail } = takeMouseReports('a\u001b[<0;12;5Mb\u001b[<0;12;5mc');
    assert.deepEqual(reports, [
      { button: 0, col: 12, row: 5, release: false },
      { button: 0, col: 12, row: 5, release: true },
    ]);
    assert.equal(rest, 'abc');
    assert.equal(tail, '');
  });

  it('keeps the start of a report cut off at the end, for the next read', () => {
    const whole = '\u001b[<0;12;5M';
    for (const cut of ['\u001b[<', '\u001b[<0', '\u001b[<0;12;']) {
      const { reports, rest, tail } = takeMouseReports(`x${cut}`);
      assert.deepEqual(reports, []);
      assert.equal(rest, 'x');
      assert.equal(tail, cut);
      assert.deepEqual(takeMouseReports(tail + whole.slice(cut.length)).reports, [{ button: 0, col: 12, row: 5, release: false }]);
    }
    // Not the start of a mouse report: left alone.
    assert.deepEqual(takeMouseReports('\u001b[A'), { reports: [], rest: '\u001b[A', tail: '' });
  });

  it('counts a press of the left button, with or without modifiers, as a click; nothing else', () => {
    const report = (button: number, release = false) => ({ button, col: 1, row: 1, release });
    assert.equal(isLeftPress(report(0)), true);
    assert.equal(isLeftPress(report(4)), true, 'with Shift');
    assert.equal(isLeftPress(report(16)), true, 'with Ctrl');
    assert.equal(isLeftPress(report(0, true)), false, 'a release');
    assert.equal(isLeftPress(report(1)), false, 'middle');
    assert.equal(isLeftPress(report(2)), false, 'right');
    assert.equal(isLeftPress(report(32)), false, 'a drag');
    assert.equal(isLeftPress(report(64)), false, 'wheel up');
    assert.equal(isLeftPress(report(65)), false, 'wheel down');
  });
});
