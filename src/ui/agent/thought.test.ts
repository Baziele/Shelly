import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayWidth } from '../../render/text-width.js';
import { lineText, lineWidth, type Line } from './lines.js';
import { resolveColors } from './palette.js';
import {
  formatLiveThought,
  formatOpenThought,
  OPEN_THOUGHT_ROWS,
  formatThoughtRow,
  isBlankThought,
  liveThought,
  shimmer,
  SHIMMER,
  stripMarkdown,
  thoughtDuration,
  thoughtHeadline,
} from './thought.js';

const SUMMARIZED = [
  '**Planning the site structure**',
  '',
  'The user wants a blog-like site. I should keep it to plain HTML, CSS and JS.',
  '',
  '**Designing the CPU diagram**',
  '',
  'The diagram needs the *ALU*, the `registers` and the bus.',
].join('\n');

describe('thoughtHeadline', () => {
  it('is the first bold heading line', () => {
    assert.equal(thoughtHeadline(SUMMARIZED), 'Planning the site structure');
    assert.equal(thoughtHeadline('Some lead-in.\n\n**Checking the simulator**\n\nIt runs.'), 'Checking the simulator');
    assert.equal(thoughtHeadline('## Looking at `index.html`\n\nIt has a bug.'), 'Looking at index.html');
  });

  it('is the first sentence when there is no heading, markdown dropped', () => {
    assert.equal(thoughtHeadline('I should read **the config** first. Then the tests.'), 'I should read the config first');
    assert.equal(thoughtHeadline('Why does `make` fail? Maybe the path.'), 'Why does make fail?');
    assert.equal(thoughtHeadline('Just a fragment with no end'), 'Just a fragment with no end');
    assert.equal(thoughtHeadline('\n\n  Two\nlines. More.'), 'Two lines');
  });

  it('does not take a bold phrase inside a sentence for a heading', () => {
    assert.equal(thoughtHeadline('This is **important** to get right.'), 'This is important to get right');
  });
});

describe('stripMarkdown', () => {
  it('drops bold, emphasis and code markers, and keeps arithmetic', () => {
    assert.equal(stripMarkdown('**bold** and *em* and _em_ and `code`'), 'bold and em and em and code');
    assert.equal(stripMarkdown('2 * 3 = 6'), '2 * 3 = 6');
    assert.equal(stripMarkdown('snake_case_name'), 'snake_case_name');
  });
});

describe('thoughtDuration', () => {
  it('says how long, or briefly under a second', () => {
    assert.equal(thoughtDuration(0), 'Thought briefly');
    assert.equal(thoughtDuration(999), 'Thought briefly');
    assert.equal(thoughtDuration(1000), 'Thought for 1s');
    assert.equal(thoughtDuration(14_400), 'Thought for 14s');
    assert.equal(thoughtDuration(65_000), 'Thought for 1m 05s');
    assert.equal(thoughtDuration(undefined), 'Thought');
  });
});

describe('formatThoughtRow', () => {
  it('is one row: glyph, duration, headline', () => {
    const row = formatThoughtRow(SUMMARIZED, 14_000, 100);
    assert.equal(lineText(row), '✻ Thought for 14s · Planning the site structure');
    const headline = row.at(-1)!;
    assert.equal(headline.tone, 'muted');
    assert.equal(headline.italic, true);
    assert.equal(row[0]!.tone, 'accent');
    assert.ok(row[0]!.fg, 'the glyph is a dimmer accent where there are colours');
  });

  it('is cut with … to the width', () => {
    const row = formatThoughtRow(SUMMARIZED, 14_000, 30);
    assert.equal(lineWidth(row), 30);
    assert.ok(lineText(row).endsWith('…'), lineText(row));
  });

  it('has no separator without a headline', () => {
    assert.equal(lineText(formatThoughtRow('', 300, 40)), '✻ Thought briefly');
  });
});

describe('liveThought', () => {
  it('shows the latest heading and the text after it', () => {
    assert.deepEqual(liveThought(SUMMARIZED), {
      headline: 'Designing the CPU diagram',
      tail: 'The diagram needs the ALU, the registers and the bus.',
    });
  });

  it('says Thinking before the first heading', () => {
    assert.deepEqual(liveThought('Let me look at *this*.'), { headline: 'Thinking', tail: 'Let me look at this.' });
    assert.deepEqual(liveThought('**Half a head'), { headline: 'Thinking', tail: 'Half a head' });
  });

  it('has no tail right after a heading', () => {
    assert.deepEqual(liveThought('Lead in.\n\n**Checking the simulator**\n'), { headline: 'Checking the simulator', tail: '' });
  });
});

describe('isBlankThought', () => {
  it('is true for whitespace and bare markers only', () => {
    assert.equal(isBlankThought(''), true);
    assert.equal(isBlankThought(' \n\t'), true);
    assert.equal(isBlankThought('****'), true);
    assert.equal(isBlankThought('Hm'), false);
  });
});

describe('shimmer', () => {
  it('moves a bright band along the text, a step per tick, in truecolor and 256 colours', () => {
    for (const depth of ['truecolor', 'ansi256'] as const) {
      const brightest = (tick: number): number => {
        const segments = shimmer('Designing the widgets', tick, depth);
        assert.equal(segments.map((segment) => segment.text).join(''), 'Designing the widgets');
        let best = 0;
        segments.forEach((segment, index) => {
          const color = resolveColors(segment, depth).fg;
          assert.ok(color && typeof color === 'object', 'an explicit colour');
          const value = (c: typeof color) => c.r + c.g + c.b;
          if (value(color) > value(resolveColors(segments[best]!, depth).fg as typeof color)) {
            best = index;
          }
        });
        return best;
      };
      const first = brightest(0);
      assert.equal(brightest(1), first + 1, depth);
      assert.equal(brightest(2), first + 2, depth);
    }
  });

  it('uses the shimmer colours, bright in the middle', () => {
    const peak = SHIMMER[2]!;
    const segments = shimmer('x'.repeat(21), 0, 'truecolor');
    // 21 characters + 8 cells of gap: the middle of the gradient falls at index 14.
    assert.deepEqual(segments[14]!.fg, { r: peak.r, g: peak.g, b: peak.b });
    assert.deepEqual(segments[0]!.fg, SHIMMER[0]);
  });

  it('is just the accent, bold, at 16 colours and without colour', () => {
    for (const depth of ['ansi16', 'none'] as const) {
      const at = (tick: number) => shimmer('Designing', tick, depth, { bold: true });
      assert.deepEqual(at(0), [{ text: 'Designing', tone: 'accent', bold: true }]);
      assert.deepEqual(at(5), at(0), 'no change from frame to frame');
    }
  });
});

describe('formatLiveThought', () => {
  const body = 'The decoder has to light up the opcode bits as the instruction leaves the IR, so the top four bits can be matched against the table.';
  const thought = `**Designing the widgets**\n\n${body}`;

  it('shows the headline over the last two lines of the text after it', () => {
    const lines = formatLiveThought(thought, 40, 0, 'none');
    assert.equal(lines.length, 3);
    assert.equal(lineText(lines[0]!), '✻ Designing the widgets');
    assert.equal(lines[0]!.at(-1)!.bold, true);
    const [older, newest] = [lines[1]!, lines[2]!];
    assert.ok(lineText(older).startsWith('  '));
    assert.ok(lineText(newest).endsWith(' ▍'), lineText(newest));
    assert.equal(older.at(-1)!.italic, true);
    assert.equal(newest.at(-1)!.italic, true);
    assert.equal(newest.at(-1)!.fg, undefined, 'the newest line is muted');
    assert.ok(older.at(-1)!.fg, 'the older line is fainter');
    assert.ok(lineText(newest).includes('against the table.'));
    for (const line of lines) {
      assert.ok(lineWidth(line) <= 40);
    }
  });

  it('keeps within a narrow width', () => {
    for (const width of [12, 20]) {
      const lines = formatLiveThought(thought, width, 3, 'truecolor');
      assert.equal(lines.length, 3);
      for (const line of lines) {
        assert.ok(lineWidth(line) <= width, `${width}: ${lineText(line)}`);
      }
    }
  });

  it('wraps wide characters by their cells', () => {
    const wide = `**整理**\n\n${'漢字のテキスト、'.repeat(8)}終わり`;
    const lines = formatLiveThought(wide, 30, 0, 'ansi256');
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.ok(displayWidth(lineText(line)) <= 30, lineText(line));
    }
    assert.ok(lineText(lines[2]!).endsWith('り ▍'), lineText(lines[2]!));
  });

  it('shows only the headline with nothing after it yet, and nothing for a blank thought', () => {
    assert.equal(formatLiveThought('**Designing the widgets**\n', 40, 0, 'none').length, 1);
    assert.deepEqual(formatLiveThought('  \n', 40, 0, 'none'), []);
  });

  it('shows one line when the text after the heading is short', () => {
    const lines = formatLiveThought('**Checking**\n\nIt runs.', 40, 0, 'none');
    assert.deepEqual(lines.map(lineText), ['✻ Checking', '  It runs. ▍']);
  });

  it('parses a live thought once per text and width when given its block, not on every tick', () => {
    const block = {};
    const text = '**Designing**\n\n' + 'A long thought that wraps. '.repeat(40);
    const first = formatLiveThought(text, 60, 0, 'truecolor', block);
    const again = formatLiveThought(text, 60, 1, 'truecolor', block);
    assert.deepEqual(again.slice(1), first.slice(1), 'the same tail on the next tick');
    const more = formatLiveThought(text + ' And then some more.', 60, 2, 'truecolor', block);
    assert.match(more.at(-1)!.map((segment) => segment.text).join(''), /some more\. ▍$/, 'new text is parsed again');
    const narrower = formatLiveThought(text, 40, 2, 'truecolor', block);
    assert.ok(narrower.every((line) => line.map((segment) => segment.text).join('').length <= 40), 'and a new width');
  });
});

describe('formatOpenThought', () => {
  const text = (lines: Line[]): string[] => lines.map((line) => line.map((segment) => segment.text).join(''));

  it('shows the row, then the text muted and in italics, without the heading the row already says', () => {
    const lines = formatOpenThought('**Planning**\n\nFirst *this*.\n\n\n**Then**\nthat `code`.', 500, 40);
    assert.deepEqual(text(lines), ['✻ Thought briefly · Planning', '  First this.', '', '  Then', '  that code.']);
    assert.ok(lines.slice(1).flat().filter((segment) => segment.text.trim() !== '').every((segment) => segment.tone === 'muted'));
    assert.ok(lines[1]!.some((segment) => segment.italic));
  });

  it('wraps to the width and stops at 20 rows, counting the rest', () => {
    const long = Array.from({ length: 25 }, (_, index) => `Line ${index}`).join('\n');
    const lines = text(formatOpenThought(long, 3000, 30));
    assert.equal(lines.length, 1 + OPEN_THOUGHT_ROWS + 1);
    assert.equal(lines.at(-1), '  … 5 more lines');
    const wrapped = text(formatOpenThought(`Intro.\n\n${'word '.repeat(20)}`, 3000, 20));
    assert.ok(wrapped.every((line) => line.length <= 20), wrapped.join('\n'));
  });
});
