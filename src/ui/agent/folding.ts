/*
 * What the user has opened and closed while a turn is on screen, and where
 * the keyboard focus is. Pure state: the view says which items are
 * foldable (bundles, finished thoughts, a step on its own with details) and
 * draws them as this says.
 *
 * A target is an item (`{ key }`) or, inside an unfolded bundle, one of its
 * steps (`{ key, step }`). Targets are in screen order, top to bottom: an
 * item, then its steps when it is open.
 */

export interface FoldTarget {
  readonly key: string;
  /** A step of a bundle, by its index in the bundle. */
  readonly step?: number;
}

export interface FoldableItem {
  readonly key: string;
  /** How it shows when the user has not chosen: a running bundle and a step's details are open. */
  readonly openByDefault: boolean;
  /** The steps shown when it is open, by index; empty for anything but a bundle. */
  readonly steps: readonly number[];
}

export const sameTarget = (a: FoldTarget | undefined, b: FoldTarget | undefined): boolean =>
  a !== undefined && b !== undefined && a.key === b.key && a.step === b.step;

export class Folding {
  /** The user's choice per item, where they made one. */
  private readonly chosen = new Map<string, boolean>();
  /** The step of a bundle whose details are open, per bundle. */
  private readonly openSteps = new Map<string, number>();
  private current: FoldTarget | undefined;

  get focus(): FoldTarget | undefined {
    return this.current;
  }

  isOpen(item: FoldableItem): boolean {
    return this.chosen.get(item.key) ?? item.openByDefault;
  }

  /** The step of bundle `key` whose details are open, if any. */
  openStep(key: string): number | undefined {
    return this.openSteps.get(key);
  }

  /** Every target, in screen order. */
  targets(items: readonly FoldableItem[]): FoldTarget[] {
    return items.flatMap((item) => [
      { key: item.key },
      ...(this.isOpen(item) ? item.steps.map((step) => ({ key: item.key, step })) : []),
    ]);
  }

  /**
   * ↑ (-1) or ↓ (+1). With no focus, either focuses the newest item;
   * otherwise the focus moves one target, stopping at the ends. Returns
   * whether anything is foldable at all.
   */
  move(items: readonly FoldableItem[], direction: -1 | 1): boolean {
    this.validate(items);
    const targets = this.targets(items);
    if (targets.length === 0) {
      return false;
    }
    if (!this.current) {
      this.current = { key: items.at(-1)!.key };
      return true;
    }
    const index = targets.findIndex((target) => sameTarget(target, this.current));
    this.current = targets[Math.min(targets.length - 1, Math.max(0, index + direction))];
    return true;
  }

  /** ⏎: open what is focused if it is closed, close it if it is open. */
  toggle(items: readonly FoldableItem[], target: FoldTarget | undefined = this.current): boolean {
    const item = target && items.find((candidate) => candidate.key === target.key);
    if (!target || !item) {
      return false;
    }
    if (target.step === undefined) {
      this.set(item, !this.isOpen(item));
    } else if (this.openSteps.get(item.key) === target.step) {
      this.openSteps.delete(item.key);
    } else {
      this.openSteps.set(item.key, target.step);
    }
    this.validate(items);
    return true;
  }

  /** →: open what is focused. */
  unfold(items: readonly FoldableItem[]): boolean {
    const target = this.current;
    const item = target && items.find((candidate) => candidate.key === target.key);
    if (!target || !item) {
      return false;
    }
    if (target.step === undefined) {
      this.set(item, true);
    } else {
      this.openSteps.set(item.key, target.step);
    }
    return true;
  }

  /** ←: close what is focused; on a step whose details are closed, close its bundle and focus that. */
  fold(items: readonly FoldableItem[]): boolean {
    const target = this.current;
    const item = target && items.find((candidate) => candidate.key === target.key);
    if (!target || !item) {
      return false;
    }
    if (target.step !== undefined && this.openSteps.get(item.key) === target.step) {
      this.openSteps.delete(item.key);
      return true;
    }
    this.set(item, false);
    this.current = { key: item.key };
    return true;
  }

  /** Whether what is focused is open now: ⏎ would close it. */
  focusedOpen(items: readonly FoldableItem[]): boolean {
    const target = this.current;
    const item = target && items.find((candidate) => candidate.key === target.key);
    if (!target || !item) {
      return false;
    }
    return target.step === undefined ? this.isOpen(item) : this.openSteps.get(item.key) === target.step;
  }

  clearFocus(): boolean {
    const had = this.current !== undefined;
    this.current = undefined;
    return had;
  }

  /**
   * Items went to scrollback (`gone`), leaving `items` live: a focus on one
   * of them moves to the first item still live, or clears; what was chosen
   * about them is forgotten.
   */
  committed(gone: ReadonlySet<string>, items: readonly FoldableItem[]): void {
    for (const key of gone) {
      this.chosen.delete(key);
      this.openSteps.delete(key);
    }
    if (this.current && gone.has(this.current.key)) {
      const next = items[0];
      this.current = next ? { key: next.key } : undefined;
    }
  }

  /**
   * Keep the focus on something shown: a step of a bundle that closed goes
   * to its bundle; an item no longer foldable (or gone) loses it.
   */
  validate(items: readonly FoldableItem[]): void {
    const target = this.current;
    if (!target) {
      return;
    }
    const item = items.find((candidate) => candidate.key === target.key);
    if (!item) {
      this.current = undefined;
    } else if (target.step !== undefined && (!this.isOpen(item) || !item.steps.includes(target.step))) {
      this.current = { key: item.key };
    }
  }

  private set(item: FoldableItem, open: boolean): void {
    // What the user chose sticks, even where it is the default now: a running bundle they opened
    // stays open once it is done.
    this.chosen.set(item.key, open);
    // Closed (by the user or by default), a bundle shows no step's details when opened again.
    if (!open) {
      this.openSteps.delete(item.key);
    }
  }
}
