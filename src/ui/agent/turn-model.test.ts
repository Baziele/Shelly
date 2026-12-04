import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ThreadEvent, ToolCall } from '../../protocol/schema.js';
import { hasGapBefore, toolDuration, toolStart, TurnModel, type Phase } from './turn-model.js';

/** Read through a function: assert/strict narrows a getter's value after one check. */
const phaseOf = (model: TurnModel): Phase => model.phase;

let seq = 0;
const ev = <T extends ThreadEvent['type']>(event: Omit<Extract<ThreadEvent, { type: T }>, 'seq'>): ThreadEvent =>
  ({ ...event, seq: ++seq }) as unknown as ThreadEvent;
const text = (messageId: string, chunk: string, kind: 'text' | 'thought' = 'text') =>
  ev<'message.chunk'>({ type: 'message.chunk', turnId: 't', messageId, kind, text: chunk });
/** A chunk merged after its turn ended: the message's whole text. */
const whole = (messageId: string, chunk: string, kind: 'text' | 'thought' = 'text') =>
  ev<'message.chunk'>({ type: 'message.chunk', turnId: 't', messageId, kind, text: chunk, replace: true });
const tool = (id: string, status: ToolCall['status'], title = `tool ${id}`) =>
  ev<'tool.updated'>({ type: 'tool.updated', turnId: 't', tool: { id, title, kind: 'execute', status, locations: [], content: [] } });
const options = [
  { optionId: 'yes', name: 'Allow once', kind: 'allow_once' as const },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' as const },
];
const ask = (requestId: string, toolCallId: string | null = null) =>
  ev<'permission.requested'>({ type: 'permission.requested', turnId: 't', requestId, toolCallId, title: `do ${requestId}`, options });
const end = (stopReason: 'end_turn' | 'cancelled' = 'end_turn') =>
  ev<'turn.ended'>({ type: 'turn.ended', turnId: 't', stopReason, error: null, durationMs: 1000 });
const kinds = (model: TurnModel) => model.blocks.map((block) => (block.kind === 'line' ? block.content.type : block.kind));

describe('TurnModel', () => {
  it('appends chunks of one message and finalizes it when something else starts', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Hello '));
    model.apply(text('m1', 'world'));
    assert.equal(model.blocks.length, 1);
    assert.equal(model.stablePrefixEnd, 0, 'a streaming message is not final');

    model.apply(tool('a', 'in_progress'));
    const [message] = model.blocks;
    assert.equal(message?.kind === 'message' && message.text, 'Hello world');
    assert.equal(model.stablePrefixEnd, 1, 'the message is final once a tool starts');
  });

  it('commits a run of tools whole, once all of it is done and something else follows', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'in_progress'));
    model.apply(tool('b', 'completed'));
    assert.equal(model.stablePrefixEnd, 0);
    model.apply(tool('a', 'completed'));
    assert.equal(model.stablePrefixEnd, 0, 'another tool may still join the run');
    model.apply(text('m', 'Done.'));
    assert.equal(model.stablePrefixEnd, 2);
    model.markCommitted(2);
    assert.equal(model.stablePrefixEnd, 2);
  });

  it('groups consecutive tools into runs; anything else ends one', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'completed'));
    model.apply(tool('b', 'completed'));
    model.apply(text('m', 'Now the tests.'));
    model.apply(tool('c', 'completed'));
    model.apply(ev<'notice'>({ type: 'notice', turnId: 't', level: 'info', text: 'Saved.' }));
    model.apply(tool('d', 'in_progress'));
    const shape = model.items().map((item) => (item.kind === 'tools' ? `tools:${item.tools.map((block) => block.tool.id).join('')}:${item.closed ? 'closed' : 'open'}` : item.block.kind));
    assert.deepEqual(shape, ['tools:ab:closed', 'message', 'tools:c:closed', 'line', 'tools:d:open']);
    assert.equal(model.stablePrefixEnd, 5, 'the open run at the end waits');
    model.apply(tool('d', 'completed'));
    assert.equal(model.stablePrefixEnd, 5);
    model.apply(end());
    assert.equal(model.stablePrefixEnd, model.blocks.length, 'the end of the turn closes the last run');
  });

  it('makes everything between two pieces of answer text one run: thoughts do not end it', () => {
    let now = 0;
    const model = new TurnModel({ now: () => now });
    const shape = () => model.items().map((item) => (item.kind === 'tools'
      ? `run:${item.steps.map((step) => (step.kind === 'tool' ? step.tool.id : 'th')).join(',')}:${item.closed ? 'closed' : 'open'}`
      : item.block.kind));
    model.apply(text('m0', 'Looking.'));
    model.apply(text('th1', 'First the listing.', 'thought'));
    assert.deepEqual(shape(), ['message', 'thought'], 'a thought alone is a thought');
    const firstKey = model.items()[1]!.key;
    now = 1000;
    model.apply(tool('a', 'completed'));
    assert.deepEqual(shape(), ['message', 'run:th,a:open'], 'the thought before the first tool is in the run');
    assert.equal(model.items()[1]!.key, firstKey, 'the run keeps its first block\'s key');
    model.apply(text('th2', 'Then the tests.', 'thought'));
    model.apply(tool('b', 'in_progress'));
    model.apply(text('th3', 'Hmm, that took a while.', 'thought'));
    model.apply(tool('b', 'completed'));
    model.apply(tool('c', 'completed'));
    model.apply(text('th4', 'All done.', 'thought'));
    assert.deepEqual(shape(), ['message', 'run:th,a,th,b,th,c,th:open']);
    assert.equal(model.items()[1]!.key, firstKey);
    assert.equal(model.stablePrefixEnd, 1, 'a thought still streaming keeps the run open');
    model.apply(text('m1', 'Fixed.'));
    assert.deepEqual(shape(), ['message', 'run:th,a,th,b,th,c,th:closed', 'message'], 'the thought before the answer is in the run');
    const run = model.items()[1]!;
    assert.ok(run.kind === 'tools');
    assert.deepEqual(run.tools.map((block) => block.tool.id), ['a', 'b', 'c']);
    assert.equal(model.stablePrefixEnd, 8);
  });

  it('keeps a run of thoughts alone as thoughts', () => {
    const model = new TurnModel();
    model.apply(text('th1', 'One.', 'thought'));
    model.apply(text('th2', 'Two.', 'thought'));
    model.apply(text('m1', 'Answer.'));
    model.apply(text('th3', 'Three.', 'thought'));
    model.apply(end());
    assert.deepEqual(model.items().map((item) => (item.kind === 'block' ? item.block.kind : 'run')), ['thought', 'thought', 'message', 'thought', 'line']);
  });

  it('closes the last run when what is on screen is settled without an end', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'completed'));
    model.apply(tool('b', 'in_progress'));
    model.settle();
    assert.equal(model.stablePrefixEnd, 2);
    const [, b] = model.blocks;
    assert.ok(b?.kind === 'tool' && b.stopped);
  });

  it('times each tool from when it runs (or is allowed) to when it is done', () => {
    let now = 1000;
    const model = new TurnModel({ now: () => now });
    model.apply(tool('a', 'pending'));
    now = 1500;
    model.apply(tool('a', 'in_progress'));
    now = 1900;
    model.apply(tool('a', 'completed'));
    model.apply(tool('b', 'pending'));
    model.apply(ask('p1', 'b'));
    now = 9000;
    model.answer('p1', 'yes');
    now = 9250;
    model.apply(tool('b', 'completed'));
    model.apply(tool('c', 'pending'));
    now = 9400;
    model.apply(tool('c', 'completed'));
    const times = model.blocks.map((block) => (block.kind === 'tool' ? [toolStart(block), block.endedAt, toolDuration(block, now)] : []));
    assert.deepEqual(times, [[1500, 1900, 400], [9000, 9250, 250], [9250, 9400, 150]]);
  });

  it('ignores updates to tools already in scrollback', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'completed'));
    model.markCommitted(1);
    model.apply(tool('a', 'failed'));
    const [block] = model.blocks;
    assert.equal(block?.kind === 'tool' && block.tool.status, 'completed');
  });

  it('keeps a thought live while it streams, and makes it final, timed, once text arrives', () => {
    let now = 1000;
    const model = new TurnModel({ now: () => now });
    model.apply(ev<'turn.started'>({ type: 'turn.started', turnId: 't', text: 'q', at: 0 }));
    model.apply(text('th', 'Looking at ', 'thought'));
    now = 5000;
    model.apply(text('th', 'the logs', 'thought'));
    assert.deepEqual(kinds(model), ['thought']);
    const [thought] = model.blocks;
    assert.equal(thought?.kind === 'thought' && thought.text, 'Looking at the logs');
    assert.equal(model.stablePrefixEnd, 0, 'a streaming thought is not final');
    assert.equal(phaseOf(model).type, 'thinking');

    now = 15_400;
    model.apply(text('m1', 'Found it'));
    assert.deepEqual(kinds(model), ['thought', 'message']);
    assert.equal(thought?.final, true);
    assert.equal(thought?.kind === 'thought' && thought.durationMs, 14_400, 'from its first chunk to when it became final');
    assert.equal(model.stablePrefixEnd, 1);
    assert.equal(phaseOf(model).type, 'writing');
  });

  it('commits thoughts in order with text and tools', () => {
    const model = new TurnModel();
    model.apply(text('th1', '**Planning**\n\nFirst.', 'thought'));
    model.apply(text('m1', 'I will look.'));
    model.apply(text('th2', 'Reading the file.', 'thought'));
    assert.equal(model.blocks[1]?.final, true, 'the message is final once a thought starts');
    model.apply(tool('a', 'in_progress'));
    model.apply(text('th3', 'Now to check it', 'thought'));
    model.apply(tool('a', 'completed'));
    model.apply(text('m2', 'Done.'));
    assert.deepEqual(kinds(model), ['thought', 'message', 'thought', 'tool', 'thought', 'message']);
    assert.equal(model.stablePrefixEnd, 5, 'all but the message still streaming');
    model.apply(end());
    assert.deepEqual(kinds(model), ['thought', 'message', 'thought', 'tool', 'thought', 'message', 'summary']);
    assert.equal(model.stablePrefixEnd, 7);
  });

  it('starts a new thought for a new messageId, and makes the last final when the turn ends', () => {
    const model = new TurnModel();
    model.apply(text('th1', 'One.', 'thought'));
    model.apply(text('th2', 'Two.', 'thought'));
    assert.deepEqual(model.blocks.map((block) => block.final), [true, false]);
    model.apply(end());
    assert.deepEqual(kinds(model), ['thought', 'thought', 'summary']);
    assert.ok(model.blocks.every((block) => block.final));
  });

  it('leaves nothing behind for a blank thought (thinking sent only as a signature)', () => {
    const model = new TurnModel();
    model.apply(text('th1', '', 'thought'));
    model.apply(text('th1', '  \n', 'thought'));
    assert.equal(model.blocks.length, 0);
    assert.equal(phaseOf(model).type, 'thinking');
    model.apply(tool('a', 'completed'));
    model.apply(text('th2', '**', 'thought'));
    model.apply(text('th2', '**', 'thought'));
    model.apply(end());
    assert.deepEqual(kinds(model), ['tool', 'summary']);
  });

  it('keeps one thought going through a permission prompt, a plan or a notice that arrives mid-thought', () => {
    for (const event of [
      ask('p1'),
      ev<'plan.updated'>({ type: 'plan.updated', turnId: 't', entries: [] }),
      ev<'notice'>({ type: 'notice', turnId: 't', level: 'info', text: 'hi' }),
    ]) {
      const model = new TurnModel();
      model.apply(text('th', '**Planning**\n\nHmm.', 'thought'));
      model.apply(event);
      model.apply(text('th', ' Right.', 'thought'));
      const thoughts = model.blocks.filter((block) => block.kind === 'thought');
      assert.equal(thoughts.length, 1, `one thought row, not two (${event.type})`);
      assert.equal(thoughts[0]?.kind === 'thought' && thoughts[0].text, '**Planning**\n\nHmm. Right.', event.type);
      assert.equal(thoughts[0]?.final, false, `still streaming after a ${event.type}`);
      model.apply(text('m', 'Done.'));
      assert.equal(thoughts[0]?.final, true, 'text ends it');
    }
  });

  it('shows phases: starting, running a tool, waiting, stopping', () => {
    const model = new TurnModel();
    assert.equal(phaseOf(model).type, 'starting');
    model.apply(ev<'turn.started'>({ type: 'turn.started', turnId: 't', text: 'q', at: 0 }));
    assert.equal(phaseOf(model).type, 'thinking');
    model.apply(tool('a', 'in_progress', 'pnpm test'));
    const phase = phaseOf(model);
    assert.equal(phase.type === 'running' && phase.tool.title, 'pnpm test');
    model.apply(ask('p1'));
    assert.equal(phaseOf(model).type, 'waiting');
    model.stopping = true;
    assert.equal(phaseOf(model).type, 'stopping');
  });

  it('queues permission requests and shows the oldest first', () => {
    const model = new TurnModel();
    model.apply(ask('p1'));
    model.apply(ask('p2'));
    model.apply(ask('p1'));
    assert.deepEqual(model.permissions.map((request) => request.requestId), ['p1', 'p2']);
  });

  it('folds an answer into the tool it was about', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'pending'));
    model.apply(ask('p1', 'a'));
    model.answer('p1', 'yes');
    assert.equal(model.permissions.length, 0);
    const [block] = model.blocks;
    assert.equal(block?.kind === 'tool' && block.permission, 'allow_once');

    // The daemon's echo of this client's own answer changes nothing.
    model.apply(ev<'permission.resolved'>({ type: 'permission.resolved', turnId: 't', requestId: 'p1', optionId: 'no' }));
    const [after] = model.blocks;
    assert.equal(after?.kind === 'tool' && after.permission, 'allow_once');
  });

  it('records an answer given elsewhere, or a cancelled prompt, as a line when no tool is on screen', () => {
    const model = new TurnModel();
    model.apply(ask('p1'));
    model.apply(ev<'permission.resolved'>({ type: 'permission.resolved', turnId: 't', requestId: 'p1', optionId: 'no' }));
    model.apply(ask('p2'));
    model.apply(end('cancelled'));
    const outcomes = model.blocks.flatMap((block) =>
      block.kind === 'line' && block.content.type === 'permission' ? [block.content.outcome] : []);
    assert.deepEqual(outcomes, ['reject_once', null]);
  });

  it('ends a turn: unfinished tools stop, the plan and a summary are appended, everything is final', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Working'));
    model.apply(tool('a', 'in_progress'));
    model.apply(ev<'plan.updated'>({ type: 'plan.updated', turnId: 't', entries: [{ content: 'step', priority: 'high', status: 'completed' }] }));
    model.apply(end());
    assert.deepEqual(kinds(model), ['message', 'tool', 'plan', 'summary']);
    assert.equal(model.stablePrefixEnd, 4);
    const toolBlock = model.blocks[1];
    assert.equal(toolBlock?.kind === 'tool' && toolBlock.stopped, true);
    assert.equal(phaseOf(model).type, 'ended');
    assert.equal(model.plan, undefined);
  });

  it('replaces what it has of a message with a `replace` chunk, as a watch resumed after compaction sends', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Hel'));
    model.apply(whole('m1', 'Hello'));
    model.apply(text('m1', ' there'));
    assert.equal(model.blocks.length, 1);
    const [message] = model.blocks;
    assert.equal(message?.kind === 'message' && message.text, 'Hello there');

    model.apply(text('m2', 'Hmm', 'thought'));
    model.apply(whole('m2', 'Hmm, right', 'thought'));
    const thought = model.blocks[1];
    assert.equal(thought?.kind === 'thought' && thought.text, 'Hmm, right');
  });

  it('updates a replayed thought still on screen, and leaves one in scrollback be', () => {
    const model = new TurnModel();
    model.apply(text('th', 'Hm', 'thought'));
    model.apply(tool('a', 'completed'));
    model.apply(whole('th', 'Hmm, right', 'thought'));
    assert.deepEqual(kinds(model), ['thought', 'tool']);
    const [thought] = model.blocks;
    assert.equal(thought?.kind === 'thought' && thought.text, 'Hmm, right');
    model.markCommitted(2);
    model.apply(whole('th', 'Hmm, right. More', 'thought'));
    assert.deepEqual(kinds(model), ['thought', 'tool']);
    assert.equal(thought?.kind === 'thought' && thought.text, 'Hmm, right');
  });

  it('shows only the rest of a replaced message whose start is already in scrollback', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Hel'));
    model.apply(tool('a', 'completed'));
    model.markCommitted(2);
    model.apply(whole('m1', 'Hello'));
    const shown = model.blocks.flatMap((block) => (block.kind === 'message' ? [block.text] : []));
    assert.deepEqual(shown, ['Hel', 'lo']);
  });

  it('counts each tool once', () => {
    const model = new TurnModel();
    model.apply(tool('a', 'pending'));
    model.apply(tool('a', 'in_progress'));
    model.apply(tool('b', 'completed'));
    assert.equal(model.toolCount, 2);
  });
});

describe('TurnModel at the end of a turn', () => {
  it('puts the plan before the closing message, so the conclusion comes after its checklist', () => {
    const model = new TurnModel();
    model.apply(ev<'plan.updated'>({ type: 'plan.updated', turnId: 't', entries: [{ content: 'step', priority: 'high', status: 'completed' }] }));
    model.apply(tool('a', 'completed'));
    model.markCommitted(1);
    model.apply(text('m1', 'All done: here is what changed.'));
    model.apply(end());
    assert.deepEqual(kinds(model).slice(1), ['plan', 'message', 'summary']);
  });

  it('records whether the turn showed anything, for the footer', () => {
    const empty = new TurnModel();
    empty.apply(end());
    const summary = empty.blocks.at(-1);
    assert.ok(summary?.kind === 'line' && summary.content.type === 'summary');
    assert.equal(summary.content.type === 'summary' && summary.content.produced, false);
    assert.equal(summary.content.type === 'summary' && summary.content.noticed, false);
  });

  it('adds no footer (nor a gap for one) when a notice is all the turn showed', () => {
    const model = new TurnModel();
    model.apply(ev<'notice'>({ type: 'notice', turnId: 't', level: 'warning', text: 'no reply' }));
    model.apply(end());
    assert.deepEqual(kinds(model), ['notice']);
    assert.equal(phaseOf(model).type, 'ended');
  });
});

describe('hasGapBefore', () => {
  it('sets prose apart from tool rows, keeps tool rows together', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Hi'));
    model.apply(tool('a', 'completed'));
    model.apply(tool('b', 'completed'));
    model.apply(text('m2', 'Done'));
    model.apply(end());
    const gaps = model.blocks.map((block, index) => hasGapBefore(model.blocks[index - 1], block));
    assert.deepEqual(gaps, [false, true, false, true, true]);
  });

  it('draws a run with its thoughts as one piece, set apart only as a tool row is', () => {
    const model = new TurnModel();
    model.apply(text('m1', 'Hi'));
    model.apply(text('th1', 'Hmm.', 'thought'));
    model.apply(tool('a', 'completed'));
    model.apply(text('th2', 'Right.', 'thought'));
    model.apply(ev<'notice'>({ type: 'notice', turnId: 't', level: 'info', text: 'Saved.' }));
    model.apply(text('m2', 'Done'));
    assert.deepEqual(model.items().map((item) => model.gapBefore(item)), [false, true, false, true]);
  });

  it('sets thoughts apart from what is around them', () => {
    const model = new TurnModel();
    model.apply(text('th1', 'Hmm.', 'thought'));
    model.apply(tool('a', 'completed'));
    model.apply(text('th2', 'Right.', 'thought'));
    model.apply(text('m1', 'Done'));
    const gaps = model.blocks.map((block, index) => hasGapBefore(model.blocks[index - 1], block));
    assert.deepEqual(gaps, [false, true, true, true]);
  });
});
