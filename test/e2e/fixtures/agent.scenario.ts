import { base } from '../../fixtures/fake-agent/scenarios/_shared.js';
import { script as markdown } from '../../fixtures/fake-agent/scenarios/markdown-showcase.js';
import { script as permission } from '../../fixtures/fake-agent/scenarios/permission.js';
import { script as tools } from '../../fixtures/fake-agent/scenarios/tool-heavy.js';
import { LONG_ANSWER } from '../../fixtures/fake-agent/scenarios/long-answer.js';
import { defineScenario, type Step } from '../../fixtures/fake-agent/types.js';

/*
 * The fake agent behind the end-to-end tests, picked by a word in the
 * prompt. Anything else is echoed back, context and all, so a test can read
 * what Shelly sent.
 */

/** 120 numbered lines, quickly: taller than any test terminal. */
const longLines = Array.from({ length: 120 }, (_, i) => `- line ${String(i + 1).padStart(3, '0')} of the long answer`).join('\n');

const work = (ms: number): Step[] => [
  { type: 'message', text: 'Starting on it.\n\n' },
  { type: 'tool_call', id: 'build', title: 'make build', kind: 'execute', status: 'in_progress' },
  { type: 'wait', ms },
  { type: 'tool_update', id: 'build', status: 'completed', content: [{ type: 'text', text: 'build ok' }] },
  { type: 'message', text: 'The build **passed**.' },
];

const slowWork = work(2500);

const ROOT = '/workspace/demo';
const done = (id: string, title: string, kind: string, extra: Record<string, unknown> = {}): Step[] => [
  { type: 'tool_call', id, title, kind, status: 'in_progress', ...extra } as Step,
  { type: 'tool_update', id, status: 'completed', ...extra } as Step,
];

/**
 * A thought, a bundle of three steps, an edit on its own, then a command
 * that runs until the turn is stopped: pieces to open and close while the
 * turn is on screen (`unfold me please`).
 */
const foldable: Step[] = [
  { type: 'thought', text: '**Reading the project**\n\nI will look at the entry point and the failing test first.\n\nThen I will fix the greeting and run the tests again.' },
  ...done('read-1', 'Read src/greet.ts', 'read', { locations: [{ path: `${ROOT}/src/greet.ts` }], content: [{ type: 'content', content: { type: 'text', text: 'export const greet = (name) => {\n  return "Hello " + name;\n};\n' } }] }),
  ...done('search-1', 'grep -n "greet(" src', 'search', { content: [{ type: 'content', content: { type: 'text', text: 'Found 2 files' } }] }),
  ...done('exec-1', 'Run `pnpm test`', 'execute', { content: [{ type: 'content', content: { type: 'text', text: 'not ok 1 - greet adds a comma\nℹ tests 3\nℹ fail 1' } }] }),
  { type: 'message', text: 'The greeting lacks a comma. Fixing it.\n\n' },
  ...done('edit-1', 'Edit src/greet.ts', 'edit', {
    locations: [{ path: `${ROOT}/src/greet.ts`, line: 2 }],
    content: [{ type: 'diff', path: `${ROOT}/src/greet.ts`, oldText: 'export const greet = (name) => {\n  return "Hello " + name;\n};\n', newText: 'export const greet = (name) => {\n  return `Hello, ${name}!`;\n};\n' }],
  }),
  { type: 'message', text: 'Now the tests again.\n\n' },
  { type: 'tool_call', id: 'exec-2', title: 'Run `sleep 600`', kind: 'execute', status: 'in_progress' },
  { type: 'wait', ms: 600_000 },
];

/**
 * Thinking between tool calls, as agents do: thought, tool, thought, tool,
 * thought, tool, then the answer (`interleave thinking`). All of it but the
 * answer is one bundle.
 */
const interleaved: Step[] = [
  { type: 'thought', text: '**Looking around**\n\nFirst, what is in the project.', charsPerTick: 8, tickMs: 30 },
  { type: 'tool_call', id: 'ls-1', title: 'Run `ls src`', kind: 'execute', status: 'in_progress' },
  { type: 'wait', ms: 300 },
  { type: 'tool_update', id: 'ls-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: Array.from({ length: 30 }, (_, i) => `file-${i}.ts`).join('\n') } }] },
  { type: 'thought', text: '**Reading the entry point**\n\nThe greeting lives in greet.ts.', charsPerTick: 8, tickMs: 30 },
  ...done('read-2', 'Read src/greet.ts', 'read', { locations: [{ path: `${ROOT}/src/greet.ts` }], content: [{ type: 'content', content: { type: 'text', text: 'export const greet = (name) => `Hello ${name}`;\n' } }] }),
  { type: 'thought', text: '**Adding the comma**\n\nA one-character edit to the template string, then the tests, then done.', charsPerTick: 2, tickMs: 40 },
  { type: 'tool_call', id: 'edit-2', title: 'Edit src/greet.ts', kind: 'edit', status: 'in_progress', locations: [{ path: `${ROOT}/src/greet.ts`, line: 1 }], content: [{ type: 'diff', path: `${ROOT}/src/greet.ts`, oldText: 'export const greet = (name) => `Hello ${name}`;\n', newText: 'export const greet = (name) => `Hello, ${name}`;\n' }] },
  { type: 'wait', ms: 1500 },
  { type: 'tool_update', id: 'edit-2', status: 'completed' },
  { type: 'message', text: 'Added the comma to the greeting.' },
];

export default defineScenario({
  ...base,
  name: 'e2e',
  rules: [
    // A long answer at a person's reading pace, and as fast as an agent can send it (resize tests).
    { match: 'paced slowly', script: [{ type: 'message', text: LONG_ANSWER, charsPerTick: 12, tickMs: 50 }] },
    { match: 'paced quickly', script: [{ type: 'message', text: LONG_ANSWER, charsPerTick: 80, tickMs: 10 }] },
    { match: 'markdown', script: markdown },
    { match: 'tools', script: tools },
    { match: 'permission', script: permission },
    { match: 'long', script: [{ type: 'message', text: `Here it is:\n\n${longLines}\n\nThat was all of it.`, charsPerTick: 400, tickMs: 20 }] },
    { match: 'slow', script: slowWork },
    { match: 'unfold me please', script: foldable },
    { match: 'interleave thinking', script: interleaved },
    { match: 'marathon', script: work(7000) },
    // Refuses the prompt as ACP's authRequired, as a signed-out agent does.
    { match: 'pretend signed out', script: [{ type: 'error', code: -32000, message: 'Authentication required' }] },
    // Ends the turn having said nothing, as an agent that cannot work may.
    { match: 'say nothing', script: [{ type: 'end', stopReason: 'end_turn' }] },
    {
      match: 'name yourself',
      script: [
        { type: 'update', update: { sessionUpdate: 'session_info_update', title: 'Agent picked title' } },
        { type: 'message', text: 'Named.' },
      ],
    },
  ],
  defaultScript: [{ type: 'echo' }],
});
