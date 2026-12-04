import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Folding, type FoldableItem } from './folding.js';

const thought: FoldableItem = { key: 't', openByDefault: false, steps: [] };
const bundle: FoldableItem = { key: 'b', openByDefault: false, steps: [0, 1, 2] };
const step: FoldableItem = { key: 's', openByDefault: true, steps: [] };
const items = [thought, bundle, step];

describe('Folding', () => {
  it('starts with no focus; the first ↑ (or ↓) focuses the newest item', () => {
    for (const direction of [-1, 1] as const) {
      const folding = new Folding();
      assert.equal(folding.focus, undefined);
      assert.equal(folding.move(items, direction), true);
      assert.deepEqual(folding.focus, { key: 's' });
    }
  });

  it('moves one target at a time and stops at the ends', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.move(items, -1);
    assert.deepEqual(folding.focus, { key: 'b' });
    folding.move(items, -1);
    folding.move(items, -1);
    assert.deepEqual(folding.focus, { key: 't' });
    folding.move(items, 1);
    folding.move(items, 1);
    folding.move(items, 1);
    assert.deepEqual(folding.focus, { key: 's' });
  });

  it('has nothing to move over without foldable items', () => {
    const folding = new Folding();
    assert.equal(folding.move([], -1), false);
    assert.equal(folding.focus, undefined);
    assert.equal(folding.toggle([]), false);
  });

  it('opens and closes with ⏎, → and ←, from each item\'s default', () => {
    const folding = new Folding();
    folding.move(items, -1);
    assert.equal(folding.isOpen(step), true, 'a step shows its details by default');
    assert.equal(folding.focusedOpen(items), true);
    folding.toggle(items);
    assert.equal(folding.isOpen(step), false);
    folding.unfold(items);
    assert.equal(folding.isOpen(step), true);
    folding.fold(items);
    assert.equal(folding.isOpen(step), false);
    folding.move(items, -1);
    assert.equal(folding.isOpen(bundle), false, 'a finished bundle is folded by default');
    folding.toggle(items);
    assert.equal(folding.isOpen(bundle), true);
  });

  it('moves through an open bundle\'s steps, and opens one step\'s details at a time', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.move(items, -1);
    folding.unfold(items);
    assert.deepEqual(folding.targets(items), [{ key: 't' }, { key: 'b' }, { key: 'b', step: 0 }, { key: 'b', step: 1 }, { key: 'b', step: 2 }, { key: 's' }]);
    folding.move(items, 1);
    folding.move(items, 1);
    assert.deepEqual(folding.focus, { key: 'b', step: 1 });
    assert.equal(folding.focusedOpen(items), false);
    folding.toggle(items);
    assert.equal(folding.openStep('b'), 1);
    assert.equal(folding.focusedOpen(items), true);
    folding.move(items, 1);
    folding.unfold(items);
    assert.equal(folding.openStep('b'), 2, 'one step open at a time');
    folding.toggle(items);
    assert.equal(folding.openStep('b'), undefined, '⏎ again closes it');
  });

  it('← on a step closes its details first, then its bundle, and focuses the bundle', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.move(items, -1);
    folding.unfold(items);
    folding.move(items, 1);
    folding.toggle(items);
    folding.fold(items);
    assert.equal(folding.openStep('b'), undefined);
    assert.deepEqual(folding.focus, { key: 'b', step: 0 });
    folding.fold(items);
    assert.equal(folding.isOpen(bundle), false);
    assert.deepEqual(folding.focus, { key: 'b' });
  });

  it('closing a bundle forgets its open step, and a focus on a step it hid goes to the bundle', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.move(items, -1);
    folding.unfold(items);
    folding.move(items, 1);
    folding.toggle(items);
    folding.toggle(items, { key: 'b' });
    assert.equal(folding.isOpen(bundle), false);
    assert.equal(folding.openStep('b'), undefined);
    assert.deepEqual(folding.focus, { key: 'b' });
  });

  it('keeps what the user chose when the default changes (a running bundle that finishes)', () => {
    const folding = new Folding();
    const running: FoldableItem = { key: 'r', openByDefault: true, steps: [0, 1] };
    folding.toggle([running], { key: 'r' });
    folding.toggle([running], { key: 'r' });
    assert.equal(folding.isOpen({ ...running, openByDefault: false }), true, 'opened by the user, it stays open');
    const untouched: FoldableItem = { key: 'u', openByDefault: true, steps: [] };
    assert.equal(folding.isOpen({ ...untouched, openByDefault: false }), false, 'untouched, it folds when done');
  });

  it('moves a focus on a committed item to the first one still live, or clears it', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.move(items, -1);
    folding.move(items, -1);
    assert.deepEqual(folding.focus, { key: 't' });
    folding.committed(new Set(['t']), [bundle, step]);
    assert.deepEqual(folding.focus, { key: 'b' });
    folding.committed(new Set(['x']), [bundle, step]);
    assert.deepEqual(folding.focus, { key: 'b' }, 'another item going changes nothing');
    folding.committed(new Set(['b', 's']), []);
    assert.equal(folding.focus, undefined);
  });

  it('forgets what was chosen about committed items', () => {
    const folding = new Folding();
    folding.toggle(items, { key: 't' });
    assert.equal(folding.isOpen(thought), true);
    folding.committed(new Set(['t']), [bundle, step]);
    assert.equal(folding.isOpen(thought), false);
  });

  it('drops a focus on an item no longer foldable; Esc clears it once', () => {
    const folding = new Folding();
    folding.move(items, -1);
    folding.validate([thought, bundle]);
    assert.equal(folding.focus, undefined);
    folding.move(items, -1);
    assert.equal(folding.clearFocus(), true);
    assert.equal(folding.clearFocus(), false);
  });
});
