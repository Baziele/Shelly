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
    assert.deepEqual(lines.slice(1, 6).map(spaced), [
      ':: why does the dev server start on port 3001?',
      '✻ Thought · Checking the Vite config',
      '✓ ◎ Read vite.config.ts 30 lines',
      '✻ Thought · The config does not set a port, so something must already hold 3000',
      '▸ 2 steps ran lsof · edited vite.config.ts +1 −1',
    ]);
    assert.equal(lines[6], '');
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

  it('folds a run of tools into a bundle, draws a lone tool as its step row, thoughts between them', async () => {
    const lines = await shown(await renderHistory([
      turn(),
      thought(2, 'th1', '**First look**\n\nHm.'),
      tool(3, run('a', 'ls -la')),
      tool(4, read('b', 'package.json')),
      tool(5, write('c', 'src/NotFound.tsx', 'x\ny\nz\n')),
      thought(6, 'th2', 'Now the test.'),
      tool(7, edit('d', 'src/profile.test.ts')),
      // Text between runs splits them, as it did live; only the turn's last message shows, as its answer.
      text(8, 'm1', 'Running it.'),
      tool(9, run('e', 'pnpm test')),
      tool(10, { ...run('f', 'pnpm lint'), status: 'failed', content: [{ type: 'text', text: 'Error: 3 problems', truncated: false }] }),
      text(11, 'm2', 'Done.'),
      ended(12),
    ], options(80)), 80);
    assert.deepEqual(lines.slice(1).map((line) => spaced(line.trimEnd())), [
      ':: go',
      '✻ Thought · First look',
      '▸ 3 steps ran ls · read package.json · wrote NotFound.tsx +3',
      '✻ Thought · Now the test',
      '✓ ~ Edited src/profile.test.ts +1 −1',
      '▸ 2 steps ran pnpm · 1 failed',
      ' ✗ $ Ran pnpm lint',
      ' Error: 3 problems',
      '',
      'Done.',
      '',
      '✓ 5s · 6 tools',
    ]);
    assert.ok(!lines.some((line) => /\d\.\ds/.test(line)), 'no step times: stored events carry none');
  });

  it('cuts the thoughts and steps after whole pieces, and counts the steps left', async () => {
    const many = (count: number): ThreadEvent[] => [
      turn(),
      ...Array.from({ length: count }, (_, index): ThreadEvent[] => [
        thought(2 + index * 3, `th${index}`, `Step ${index}`),
        tool(3 + index * 3, run(`a${index}`, `make a${index}`)),
        tool(4 + index * 3, run(`b${index}`, `make b${index}`)),
      ]).flat(),
    ];
    const cut = await shown(await renderHistory(many(10), { ...options(60), maxStepRows: 7 }), 60);
    assert.deepEqual(cut.slice(1).map((line) => spaced(line.trimEnd())), [
      ':: go',
      '✻ Thought · Step 0',
      '▸ 2 steps ran make',
      '✻ Thought · Step 1',
      '▸ 2 steps ran make',
      '✻ Thought · Step 2',
      '▸ 2 steps ran make',
      '✻ Thought · Step 3',
      '… 14 more steps',
    ]);
    // One row over the cap: shown whole, not a lone row after a note.
    const whole = await shown(await renderHistory(many(4), { ...options(60), maxStepRows: 7 }), 60);
    assert.equal(whole.length, 10);
    assert.ok(!whole.some((line) => line.includes('more steps')));
    // About 12 rows by default.
    const byDefault = await shown(await renderHistory(many(10), options(60)), 60);
    assert.equal(byDefault.at(-1), '… 8 more steps');
    assert.equal(byDefault.length, 2 + 12 + 1);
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

  it('rebuilds thoughts as the live view does, a plan mid-thought and a thought resumed after a tool alike', async () => {
    const thought = (seq: number, messageId: string, text: string, replace = false): ThreadEvent =>
      ({ seq, type: 'message.chunk', turnId: 't', messageId, kind: 'thought', text, ...(replace ? { replace } : {}) });
    const events: ThreadEvent[] = [
      { seq: 1, type: 'turn.started', turnId: 't', text: 'go', at: now - 5000 },
      thought(2, 'th1', '**Planning**\n\nFirst'),
      { seq: 3, type: 'plan.updated', turnId: 't', entries: [] },
      thought(4, 'th1', ' the plan.'),
      { seq: 5, type: 'tool.updated', turnId: 't', tool: { id: 'a', title: 'tool a', kind: 'other', status: 'completed', locations: [], content: [] } },
      // The same message going on after a tool: the live view shows it as a thought of its own.
      thought(6, 'th1', ' **Checking**\n\nIt runs.'),
      // Replayed whole: it updates that thought, not the first.
      thought(7, 'th1', '**Checking again**\n\nIt runs.', true),
    ];
    const lines = await shown(await renderHistory(events, options(60)), 60);
    assert.deepEqual(lines.slice(1), [':: go', '✻ Thought · Planning', '✓ • tool a', '✻ Thought · Checking again']);
  });

  it('says so when a thread has no exchange yet', async () => {
    const lines = await shown(await renderHistory([], options(60)), 60);
    assert.equal(lines[1], 'Nothing here yet.');
  });
});
