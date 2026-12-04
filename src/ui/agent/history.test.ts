import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fixtureEvents, loadFixture } from '../../../test/fixtures/thread-events/load.js';
import { EmulatedTerminal } from '../../../test/support/emulated-terminal.js';
import type { ThreadEvent } from '../../protocol/schema.js';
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

const shown = async (text: string, width: number): Promise<string[]> => {
  const term = new EmulatedTerminal(width, 50);
  term.write(text);
  return term.allLines();
};

describe('renderHistory', () => {
  it('prints a header rule, the request, one row per tool, the cut answer and the summary', async () => {
    const lines = await shown(await renderHistory(fixtureEvents(fixture, now), options(100)), 100);
    assert.match(lines[0]!, /^── “why does the dev server start on 3001” · claude · 2h ago ─+$/);
    assert.equal(lines[0]!.length, 100);
    assert.deepEqual(lines.slice(1, 7), [
      ':: why does the dev server start on port 3001?',
      '✻ Thought · Checking the Vite config',
      '● Read vite.config.ts',
      '✻ Thought · The config does not set a port, so something must already hold 3000',
      '● $ lsof -i :3000',
      '● Edit vite.config.ts  +1 −1',
    ]);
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

  it('shows thoughts between tool calls up to the last tool shown, and none that are blank', async () => {
    const tool = (seq: number, id: string): ThreadEvent =>
      ({ seq, type: 'tool.updated', turnId: 't', tool: { id, title: `tool ${id}`, kind: 'other', status: 'completed', locations: [], content: [] } });
    const thought = (seq: number, messageId: string, text: string): ThreadEvent =>
      ({ seq, type: 'message.chunk', turnId: 't', messageId, kind: 'thought', text });
    const events: ThreadEvent[] = [
      { seq: 1, type: 'turn.started', turnId: 't', text: 'go', at: now - 5000 },
      thought(2, 'th0', ''),
      thought(3, 'th1', '**First'),
      thought(4, 'th1', ' look**\n\nHm.'),
      tool(5, 'a'),
      tool(6, 'b'),
      thought(7, 'th2', 'After b.'),
      tool(8, 'c'),
      thought(9, 'th3', 'Never shown.'),
      tool(10, 'd'),
    ];
    const lines = await shown(await renderHistory(events, { ...options(60), maxTools: 3 }), 60);
    assert.deepEqual(lines.slice(1), [':: go', '✻ Thought · First look', '● tool a', '● tool b', '✻ Thought · After b', '  … 2 more tool calls']);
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
    assert.deepEqual(lines.slice(1), [':: go', '✻ Thought · Planning', '● tool a', '✻ Thought · Checking again']);
  });

  it('says so when a thread has no exchange yet', async () => {
    const lines = await shown(await renderHistory([], options(60)), 60);
    assert.equal(lines[1], 'Nothing here yet.');
  });
});
