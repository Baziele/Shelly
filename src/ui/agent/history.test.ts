import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fixtureEvents, loadFixture } from '../../../test/fixtures/thread-events/load.js';
import { EmulatedTerminal } from '../../../test/support/emulated-terminal.js';
import type { ThreadEvent, ToolCall } from '../../protocol/schema.js';
import { renderHistory, type HistoryOptions } from './history.js';

const fixture = loadFixture('history');
const now = Date.UTC(2026, 10, 27, 12);
const options = (width: number): HistoryOptions => ({
  agentName: 'claude',
  title: fixture.title!,
  updatedAt: now - 2 * 3_600_000,
  cwd: fixture.cwd,
  home: fixture.home,
  width,
  colorDepth: 'ansi256',
  now,
});

const turn = (): ThreadEvent => ({ seq: 1, type: 'turn.started', turnId: 't', text: 'go', at: now - 5000 });
const ended = (seq: number): ThreadEvent => ({ seq, type: 'turn.ended', turnId: 't', stopReason: 'end_turn', error: null, durationMs: 5000 });
const thought = (seq: number, messageId: string, body: string): ThreadEvent =>
  ({ seq, type: 'message.chunk', turnId: 't', messageId, kind: 'thought', text: body });
const text = (seq: number, messageId: string, body: string): ThreadEvent =>
  ({ seq, type: 'message.chunk', turnId: 't', messageId, kind: 'text', text: body });
const tool = (seq: number, call: ToolCall): ThreadEvent => ({ seq, type: 'tool.updated', turnId: 't', tool: call });
const done = (call: Omit<ToolCall, 'status' | 'locations' | 'content'> & Partial<ToolCall>): ToolCall =>
  ({ status: 'completed', locations: [], content: [], ...call });
const path = (name: string): string => `${fixture.cwd}/${name}`;
const run = (id: string, command: string): ToolCall => done({ id, title: `\`${command}\``, kind: 'execute' });
const read = (id: string, name: string): ToolCall => done({ id, title: `Read ${path(name)}`, kind: 'read' });
const write = (id: string, name: string, body: string): ToolCall =>
  done({ id, title: `Write ${path(name)}`, kind: 'edit', content: [{ type: 'diff', path: path(name), oldText: null, newText: body, truncated: false }] });
const edit = (id: string, name: string): ToolCall =>
  done({ id, title: `Edit ${path(name)}`, kind: 'edit', content: [{ type: 'diff', path: path(name), oldText: 'a\n', newText: 'b\n', truncated: false }] });

/** Runs of spaces as one, for rows laid out across the width. */
const spaced = (line: string): string => line.replace(/ {2,}/g, ' ');

const shown = async (text: string, width: number): Promise<string[]> => {
  const term = new EmulatedTerminal(width, 80);
  term.write(text);
  return term.allLines();
};

describe('renderHistory', () => {
  it('prints a header rule, the request, its thoughts and steps as the live view left them, the cut answer and the summary', async () => {
    const lines = await shown(await renderHistory(fixtureEvents(fixture, now), options(100)), 100);
    assert.match(lines[0]!, /^── “why does the dev server start on 3001” · claude · 2h ago ─+$/);
    assert.equal(lines[0]!.length, 100);
    // The thoughts between the tool calls are in their bundle, as the live view leaves them.
    assert.deepEqual(lines.slice(1, 3).map(spaced), [
      ':: why does the dev server start on port 3001?',
      '▸ 3 steps read vite.config.ts · ran lsof · edited vite.config.ts +1 −1',
    ]);
    assert.equal(lines[3], '');
    assert.ok(lines.some((line) => line.startsWith('Vite starts on 3001 because')));
    assert.match(lines.at(-3)!, /^… \(\d+ more lines\)$/);
    assert.equal(lines.at(-1), '✓ 14s · 3 tools');
    const answerRows = lines.indexOf(lines.at(-3)!) - lines.indexOf('') - 1;
    assert.equal(answerRows, 20, 'the answer is cut to 20 rows');
  });

  it('fits a narrow terminal', async () => {
    const lines = await shown(await renderHistory(fixtureEvents(fixture, now), options(44)), 44);
    assert.ok(lines.every((line) => line.length <= 44));
    assert.match(lines[0]!, /^── “why does the dev …” · claude · 2h ago ──$/);
  });

  it('ends every row with CRLF, so it prints correctly in raw mode', async () => {
    const text = await renderHistory(fixtureEvents(fixture, now), options(80));
    assert.ok(text.endsWith('\r\n'));
    assert.ok(!/[^\r]\n/.test(text));
  });

  it('replaces the answer with a `replace` chunk instead of adding to it', async () => {
    const events: ThreadEvent[] = [
      { seq: 1, type: 'turn.started', turnId: 't', text: 'greet me', at: now - 5000 },
      { seq: 2, type: 'message.chunk', turnId: 't', messageId: 'm', kind: 'text', text: 'Hel' },
      { seq: 3, type: 'message.chunk', turnId: 't', messageId: 'm', kind: 'text', text: 'Hello', replace: true },
      { seq: 4, type: 'turn.ended', turnId: 't', stopReason: 'end_turn', error: null, durationMs: 1000 },
    ];
    const lines = await shown(await renderHistory(events, options(60)), 60);
    assert.ok(lines.includes('Hello'), lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes('HelHello')));
  });

  it('folds a run of tools and the thoughts between them into a bundle, draws a lone tool as its step row, thoughts alone as rows', async () => {
    const failed = (id: string, command: string): ToolCall =>
      ({ ...run(id, command), status: 'failed', content: [{ type: 'text', text: 'Error: 3 problems', truncated: false }] });
    const lines = await shown(await renderHistory([
      turn(),
      thought(2, 'th1', '**First look**\n\nHm.'),
      tool(3, run('a', 'ls -la')),
      tool(4, read('b', 'package.json')),
      tool(5, write('c', 'src/NotFound.tsx', 'x\ny\nz\n')),
      thought(6, 'th2', 'Now the test.'),
      tool(7, edit('d', 'src/profile.test.ts')),
      thought(8, 'th3', 'That should do.'),
      // Text between runs splits them, as it did live; only the turn's last message shows, as its answer.
      text(9, 'm1', 'Running it.'),
      tool(10, run('e', 'pnpm test')),
      text(11, 'm2', 'Linting.'),
      tool(12, failed('f', 'pnpm lint')),
      text(13, 'm3', 'Fixing.'),
      tool(14, read('g', 'a.ts')),
      tool(15, failed('h', 'pnpm lint')),
      text(16, 'm4', 'Hm.'),
      thought(17, 'th4', 'Nothing to run.'),
      text(18, 'm5', 'Done.'),
      ended(19),
    ], options(100)), 100);
    assert.deepEqual(lines.slice(1).map((line) => spaced(line.trimEnd())), [
      ':: go',
      '▸ 4 steps ran ls · read package.json · wrote NotFound.tsx · edited profile.test.ts +4 −1',
      '✓ $ Ran pnpm test',
      '✗ $ Ran pnpm lint',
      ' Error: 3 problems',
      '▸ 2 steps read a.ts · ran pnpm · 1 failed',
      ' ✗ $ Ran pnpm lint',
      ' Error: 3 problems',
      '✻ Thought · Nothing to run',
      '',
      'Done.',
      '',
      '✓ 5s · 8 tools',
    ]);
    assert.ok(!lines.some((line) => /\d\.\ds/.test(line)), 'no step times: stored events carry none');
  });

  it('cuts the thoughts and steps after whole pieces, and counts the steps left', async () => {
    // Runs set apart by a notice (not shown), each a thought and two tools: a bundle of two steps.
    const many = (count: number): ThreadEvent[] => [
      turn(),
      ...Array.from({ length: count }, (_, index): ThreadEvent[] => [
        { seq: 2 + index * 4, type: 'notice', turnId: 't', level: 'info', text: `Round ${index}` },
        thought(3 + index * 4, `th${index}`, `Step ${index}`),
        tool(4 + index * 4, run(`a${index}`, `make a${index}`)),
        tool(5 + index * 4, run(`b${index}`, `make b${index}`)),
      ]).flat(),
    ];
    const cut = await shown(await renderHistory(many(10), { ...options(60), maxStepRows: 7 }), 60);
    assert.deepEqual(cut.slice(1).map((line) => spaced(line.trimEnd())), [
      ':: go',
      ...Array.from({ length: 7 }, () => '▸ 2 steps ran make'),
      '… 6 more steps',
    ]);
    // One row over the cap: shown whole, not a lone row after a note.
    const whole = await shown(await renderHistory(many(8), { ...options(60), maxStepRows: 7 }), 60);
    assert.equal(whole.length, 10);
    assert.ok(!whole.some((line) => line.includes('more steps')));
    // About 12 rows by default.
    const byDefault = await shown(await renderHistory(many(20), options(60)), 60);
    assert.equal(byDefault.at(-1), '… 16 more steps');
    assert.equal(byDefault.length, 2 + 12 + 1);
    // Thoughts alone are counted as thoughts.
    const thoughts = await shown(await renderHistory([turn(), ...Array.from({ length: 10 }, (_, index) => thought(2 + index, `th${index}`, `Idea ${index}`))], { ...options(60), maxStepRows: 7 }), 60);
    assert.equal(thoughts.at(-1), '… 3 more thoughts');
  });

  it('fits thoughts, bundles and failed steps into narrow terminals', async () => {
    const events: ThreadEvent[] = [
      turn(),
      thought(2, 'th1', '**A rather long headline for a thought that will not fit**'),
      tool(3, run('a', 'pnpm install --frozen-lockfile')),
      tool(4, { ...run('b', 'pnpm build --filter @acme/web-application'), status: 'failed', content: [{ type: 'text', text: 'Error: Cannot find module @acme/shared-components', truncated: false }] }),
      tool(5, write('c', 'src/components/NotFoundPage.tsx', 'x\n')),
      ended(6),
    ];
    for (const width of [24, 32, 44, 60]) {
      const lines = await shown(await renderHistory(events, options(width)), width);
      assert.ok(lines.every((line) => line.length <= width), `${width}:\n${lines.join('\n')}`);
      assert.ok(lines.some((line) => line.startsWith('▸ 3 steps')), `${width}:\n${lines.join('\n')}`);
      assert.ok(lines.some((line) => line.trimStart().startsWith('✗')), `${width}: the failed step`);
    }
  });

  it('rebuilds thoughts as the live view does, a plan mid-thought and a thought resumed after text alike', async () => {
    const thought = (seq: number, messageId: string, text: string, replace = false): ThreadEvent =>
      ({ seq, type: 'message.chunk', turnId: 't', messageId, kind: 'thought', text, ...(replace ? { replace } : {}) });
    const events: ThreadEvent[] = [
      { seq: 1, type: 'turn.started', turnId: 't', text: 'go', at: now - 5000 },
      thought(2, 'th1', '**Planning**\n\nFirst'),
      { seq: 3, type: 'plan.updated', turnId: 't', entries: [] },
      thought(4, 'th1', ' the plan.'),
      text(5, 'm1', 'Looking.'),
      // The same message going on after text: the live view shows it as a thought of its own.
      thought(6, 'th1', ' **Checking**\n\nIt runs.'),
      // Replayed whole: it updates that thought, not the first.
      thought(7, 'th1', '**Checking again**\n\nIt runs.', true),
    ];
    const lines = await shown(await renderHistory(events, options(60)), 60);
    assert.deepEqual(lines.slice(1), [':: go', '✻ Thought · Planning', '✻ Thought · Checking again', '', 'Looking.']);
  });

  it('says so when a thread has no exchange yet', async () => {
    const lines = await shown(await renderHistory([], options(60)), 60);
    assert.equal(lines[1], 'Nothing here yet.');
  });
});
