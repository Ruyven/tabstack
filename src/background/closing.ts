// Local patch, not part of upstream tabstack: closing the tab in front goes
// back to the tab used before it, in the same window, instead of the one
// Chrome picks (the tab to its right, or the tab that opened it).
//
// Chrome brings its pick forward itself, and tells extensions about that
// (onActivated) and about the closing (onRemoved) in either order. So the
// pick is held back from the stack when it's heard after the closing, and
// taken off again when it's heard before. Kept apart from the browser so it
// can be tested.
//
// Each window's front tab is kept in storage.session too: Chrome stops the
// service worker when it's idle and starts it again for the closing, by
// which time the closed tab is gone and the browser can't say it was in front.

// How long after one of the two events the other still counts as its pair,
// and how long the tab brought forward instead has to arrive.
export const CLOSE_GAP = 1000; // ms

export interface CloseDeps {
	stack(): readonly number[];
	setStack(stack: number[]): void;
	usedAt(tabId: number): number | undefined;
	setUsedAt(tabId: number, at: number | undefined): void;
	touch(tabId: number): void;
	activate(tabId: number): Promise<unknown>;
	tabsIn(windowId: number): Promise<number[]>;
	saveFront(front: Record<string, number>): void;
	now(): number;
}

// The latest tab to come to the front of a window, with what was there
// just before it.
interface Activation {
	windowId: number;
	tabId: number;
	previous: number | undefined; // the window's front tab before it
	stack: number[];
	usedAt: number | undefined; // the tab's, before it came forward
	at: number;
}

// The front tab of a window closing.
interface Closing {
	windowId: number;
	closed: number;
	before: number[]; // the stack before Chrome's pick came forward, without the closed tab
	pick?: number; // the tab Chrome brought forward, once heard
	pickTouched: boolean; // it was put in front of the stack before the closing was heard
	pickUsedAt?: number;
	target?: number; // the tab being brought forward instead
	until: number;
}

export function createCloseRedirect(d: CloseDeps) {
	const front = new Map<number, number>(); // window id -> its front tab
	let last: Activation | null = null;
	let closing: Closing | null = null;

	const current = (windowId: number) =>
		closing && closing.windowId === windowId && d.now() < closing.until ? closing : null;

	// On starting: the front tabs saved before the service worker stopped, for
	// windows still open, else the tabs in front now.
	function restore(saved: Record<string, number> | undefined, active: { windowId: number; tabId: number }[]) {
		const open = new Set(active.map((t) => t.windowId));
		for (const [w, id] of Object.entries(saved ?? {})) if (open.has(Number(w))) front.set(Number(w), id);
		for (const t of active) if (!front.has(t.windowId)) front.set(t.windowId, t.tabId);
	}

	const saveFront = () => d.saveFront(Object.fromEntries(front));

	// tabId came to the front of windowId. False when it's Chrome's pick
	// after a closing, which mustn't go on the stack.
	function activated(windowId: number, tabId: number): boolean {
		const previous = front.get(windowId);
		front.set(windowId, tabId);
		if (previous !== tabId) saveFront();
		const c = current(windowId);
		if (c && c.target === tabId) closing = null;
		else if (c && c.pick == null) {
			c.pick = tabId;
			c.pickUsedAt = d.usedAt(tabId);
			return false;
		}
		last = { windowId, tabId, previous, stack: [...d.stack()], usedAt: d.usedAt(tabId), at: d.now() };
		return true;
	}

	// tabId closed in windowId. Call it before the tab is taken off the stack:
	// it reads the stack before its first await.
	async function removed(windowId: number, tabId: number, windowClosing: boolean): Promise<void> {
		if (windowClosing) {
			front.delete(windowId);
			saveFront();
			return;
		}
		let c: Closing;
		if (front.get(windowId) === tabId) {
			// heard before Chrome's pick
			c = {
				windowId,
				closed: tabId,
				before: without(d.stack(), tabId),
				pickTouched: false,
				until: d.now() + CLOSE_GAP,
			};
		} else if (last?.windowId === windowId && last.previous === tabId && d.now() - last.at < CLOSE_GAP) {
			// Chrome's pick was heard first, and is in front of the stack already
			c = {
				windowId,
				closed: tabId,
				before: without(last.stack, tabId),
				pick: last.tabId,
				pickTouched: true,
				pickUsedAt: last.usedAt,
				until: d.now() + CLOSE_GAP,
			};
		} else return;
		last = null;
		closing = c;

		let open: Set<number>;
		try {
			open = new Set(await d.tabsIn(windowId));
		} catch {
			open = new Set();
		}
		if (closing !== c) return;
		const target = c.before.find((id) => open.has(id));
		if (target == null || target === c.pick) {
			// Chrome's pick is the tab used before, or there's nothing better
			closing = null;
			if (c.pick != null && !c.pickTouched) d.touch(c.pick);
			return;
		}

		// The stack as it was before Chrome's pick came forward, minus tabs
		// gone since.
		const still = new Set(d.stack());
		if (c.pick != null) still.add(c.pick);
		d.setStack(c.before.filter((id) => still.has(id)));
		if (c.pickTouched && c.pick != null) d.setUsedAt(c.pick, c.pickUsedAt);
		c.target = target;
		c.until = d.now() + CLOSE_GAP;
		try {
			await d.activate(target);
		} catch {
			if (closing === c) closing = null;
		}
	}

	function windowClosed(windowId: number) {
		front.delete(windowId);
		saveFront();
		if (closing?.windowId === windowId) closing = null;
	}

	return { restore, activated, removed, windowClosed };
}

const without = (stack: readonly number[], tabId: number) => stack.filter((id) => id !== tabId);
