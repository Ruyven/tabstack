// The closeToPrevious setting: closing the tab in front goes back to the tab
// used before it, in the same window, instead of the one Chrome picks (the
// tab to its right, or the tab that opened it). Off, as it is by default, no
// front tabs are kept and nothing is held back from the stack.
//
// When the tab in front closes, Chrome tells extensions about the closing
// (onRemoved) and then about its pick coming forward (onActivated). The pick
// is held back from the stack and the tab used before is brought forward.
// A closing heard after another tab came forward isn't one of these: that
// tab was chosen, as when the address bar's "Switch to this tab" leaves a
// new tab and closes it. Kept apart from the browser so it can be tested.
//
// Each window's front tab is kept in storage.session too: Chrome stops the
// service worker when it's idle and starts it again for the closing, by
// which time the closed tab is gone and the browser can't say it was in front.

// How long Chrome's pick and then the tab brought forward instead have to
// arrive after the closing.
export const CLOSE_GAP = 1000; // ms

export interface CloseDeps {
	stack(): readonly number[];
	setStack(stack: number[]): void;
	touch(tabId: number): void;
	activate(tabId: number): Promise<unknown>;
	tabsIn(windowId: number): Promise<number[]>;
	saveFront(front: Record<string, number> | null): void; // null once it's off: nothing is kept
	now(): number;
}

// The front tab of a window closing.
interface Closing {
	windowId: number;
	before: number[]; // the stack when it closed, without it
	pick?: number; // the tab Chrome brought forward, once heard
	target?: number; // the tab being brought forward instead
	until: number;
}

export function createCloseRedirect(d: CloseDeps) {
	const front = new Map<number, number>(); // window id -> its front tab
	let closing: Closing | null = null;
	let on = false;

	const current = (windowId: number) =>
		closing && closing.windowId === windowId && d.now() < closing.until ? closing : null;

	const saveFront = () => d.saveFront(Object.fromEntries(front));

	// Turns it on, as the service worker starts or the setting is switched on:
	// the front tabs saved before the service worker stopped, for windows still
	// open, else the tabs in front now.
	function restore(saved: Record<string, number> | undefined, active: { windowId: number; tabId: number }[]) {
		on = true;
		const open = new Set(active.map((t) => t.windowId));
		for (const [w, id] of Object.entries(saved ?? {})) if (open.has(Number(w))) front.set(Number(w), id);
		for (const t of active) if (!front.has(t.windowId)) front.set(t.windowId, t.tabId);
		// none saved yet, and the service worker may stop before a tab next comes forward
		if (!saved) saveFront();
	}

	// Turns it off: no front tabs are kept, here or in storage.
	function stop() {
		on = false;
		front.clear();
		closing = null;
		d.saveFront(null);
	}

	// tabId came to the front of windowId. False when it's Chrome's pick after
	// a closing, which mustn't go on the stack.
	function activated(windowId: number, tabId: number): boolean {
		if (!on) return true;
		const previous = front.get(windowId);
		front.set(windowId, tabId);
		if (previous !== tabId) saveFront();
		const c = current(windowId);
		if (!c) return true;
		if (c.target === tabId) {
			closing = null;
		} else if (c.pick == null) {
			c.pick = tabId;
			return false;
		} else {
			// a tab other than Chrome's pick came forward: chosen, so leave it
			closing = null;
		}
		return true;
	}

	// tabId closed in windowId. Call it before the tab is taken off the stack:
	// it reads the stack before its first await.
	async function removed(windowId: number, tabId: number, windowClosing: boolean): Promise<void> {
		if (!on) return;
		if (windowClosing) {
			front.delete(windowId);
			saveFront();
			return;
		}
		if (front.get(windowId) !== tabId) return;
		const c: Closing = { windowId, before: without(d.stack(), tabId), until: d.now() + CLOSE_GAP };
		closing = c;

		let open: Set<number>;
		try {
			open = new Set(await d.tabsIn(windowId));
		} catch {
			open = new Set();
		}
		// another tab was chosen meanwhile; Chrome's pick was only passed through
		if (closing !== c) return;
		const target = c.before.find((id) => open.has(id));
		if (target == null || target === c.pick) {
			// Chrome's pick is the tab used before, or there's nothing better
			closing = null;
			if (c.pick != null) d.touch(c.pick);
			return;
		}

		// The stack as it was, minus tabs gone since
		const still = new Set(d.stack());
		d.setStack(c.before.filter((id) => still.has(id) || id === c.pick));
		c.target = target;
		c.until = d.now() + CLOSE_GAP;
		try {
			await d.activate(target);
		} catch {
			if (closing === c) closing = null;
		}
	}

	function windowClosed(windowId: number) {
		if (!on) return;
		front.delete(windowId);
		saveFront();
		if (closing?.windowId === windowId) closing = null;
	}

	return { restore, stop, activated, removed, windowClosed };
}

const without = (stack: readonly number[], tabId: number) => stack.filter((id) => id !== tabId);
