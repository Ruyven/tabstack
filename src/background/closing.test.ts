import { describe, expect, test } from "bun:test";
import { CLOSE_GAP, createCloseRedirect } from "./closing";
import { putFirst } from "./stack";

// A browser with tabs in windows, a stack kept the way index.ts keeps it,
// and Chrome's own pick when the front tab closes. The setting is on unless
// on is false.
function browser(
	windows: Record<number, number[]>,
	stack: number[],
	front: Record<number, number>,
	saved?: Record<string, number>,
	on = true,
) {
	let now = 1_000_000;
	const tabsIn = new Map(Object.entries(windows).map(([w, ids]) => [Number(w), [...ids]]));
	const activated: number[] = [];
	// savedFront: undefined until something is saved, null once it's removed
	const state = { stack: [...stack], savedFront: undefined as Record<string, number> | null | undefined };

	const r = createCloseRedirect({
		stack: () => state.stack,
		setStack: (s) => (state.stack = s),
		touch: (id) => (state.stack = putFirst(state.stack, id)),
		activate: async (id) => {
			activated.push(id);
		},
		tabsIn: async (w) => tabsIn.get(w) ?? [],
		saveFront: (f) => (state.savedFront = f),
		now: () => now,
	});
	// The setting turned on, with these tabs in front.
	const turnOn = (front: Record<number, number>, saved?: Record<string, number>) => {
		const active = Object.entries(front).map(([w, id]) => ({ windowId: Number(w), tabId: id }));
		r.restore(saved, active);
	};
	if (on) turnOn(front, saved);

	// What index.ts does on each event.
	const onActivated = (w: number, id: number) => {
		if (r.activated(w, id)) state.stack = putFirst(state.stack, id);
	};
	const onRemoved = async (w: number, id: number, windowClosing = false) => {
		const p = r.removed(w, id, windowClosing);
		state.stack = state.stack.filter((x) => x !== id);
		tabsIn.set(
			w,
			(tabsIn.get(w) ?? []).filter((x) => x !== id),
		);
		await p;
	};
	return { state, activated, onActivated, onRemoved, turnOn, turnOff: r.stop, tick: (ms: number) => (now += ms) };
}

describe("closing the tab in front", () => {
	// window 1 holds 1..4 left to right; used 2, then 4, last 1 (in front)
	const setup = () => browser({ 1: [1, 2, 3, 4], 2: [9] }, [1, 4, 9, 2, 3], { 1: 1, 2: 9 });

	test("goes back to the tab used before, not Chrome's pick", async () => {
		const b = setup();
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2); // Chrome picks the tab to the right
		await closing;
		expect(b.activated).toEqual([4]);
		b.onActivated(1, 4); // ours arriving
		expect(b.state.stack).toEqual([4, 9, 2, 3]);
	});

	test("Chrome's pick arriving after the target is chosen is still held back", async () => {
		const b = setup();
		await b.onRemoved(1, 1);
		expect(b.activated).toEqual([4]);
		b.onActivated(1, 2);
		b.onActivated(1, 4);
		expect(b.state.stack).toEqual([4, 9, 2, 3]);
	});

	test("Chrome already picked the tab used before: nothing to do", async () => {
		const b = setup();
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 4);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([4, 9, 2, 3]);
	});

	test("the tab used before is in another window: the most recent in this window", async () => {
		const b = browser({ 1: [1, 2, 3], 2: [9] }, [1, 9, 3, 2], { 1: 1, 2: 9 });
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([3]);
	});

	test("the last tab in the window closing: Chrome's pick stays", async () => {
		const b = browser({ 1: [1, 2], 2: [9] }, [1, 9, 2], { 1: 1, 2: 9 });
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([2, 9]);
	});

	test("a tab that wasn't in front closing changes nothing", async () => {
		const b = setup();
		await b.onRemoved(1, 3);
		expect(b.activated).toEqual([]);
		b.onActivated(1, 2);
		expect(b.state.stack).toEqual([2, 1, 4, 9]);
	});

	test("closing the window changes nothing", async () => {
		const b = setup();
		await b.onRemoved(1, 1, true);
		expect(b.activated).toEqual([]);
	});

	test("Chrome's pick that never comes doesn't hold back a later switch", async () => {
		const b = setup();
		await b.onRemoved(1, 1);
		b.tick(CLOSE_GAP + 1);
		b.onActivated(1, 2);
		expect(b.state.stack[0]).toBe(2);
	});
});

describe("switching to a tab that then closes the one left", () => {
	// "Switch to this tab" from a new tab's address bar: tab 5 is the new
	// tab, in front; the tab switched to is 3; the tab before the new one, 1.
	const setup = () => browser({ 1: [1, 2, 3, 5], 2: [9] }, [5, 1, 4, 9, 2, 3], { 1: 5, 2: 9 });

	test("switched first, then the new tab closes: the switch stands", async () => {
		const b = setup();
		b.onActivated(1, 3);
		await b.onRemoved(1, 5);
		expect(b.activated).toEqual([]);
		expect(b.state.stack[0]).toBe(3);
	});

	test("the new tab closes first, then the switch: the switch stands", async () => {
		const b = setup();
		const closing = b.onRemoved(1, 5);
		b.onActivated(1, 1); // Chrome's pick, passed through
		b.onActivated(1, 3); // the tab switched to
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([3, 1, 4, 9, 2]);
	});
});

describe("the setting", () => {
	// as above: window 1 holds 1..4, used 2, then 4, last 1 (in front)
	const windows = { 1: [1, 2, 3, 4], 2: [9] };
	const off = () => browser(windows, [1, 4, 9, 2, 3], {}, undefined, false);
	const on = () => browser(windows, [1, 4, 9, 2, 3], { 1: 1, 2: 9 });

	test("off: Chrome's pick stays, and nothing is kept", async () => {
		const b = off();
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([2, 4, 9, 3]);
		expect(b.state.savedFront).toBeUndefined();
	});

	test("turned on: the tabs in front then are kept, and saved at once", async () => {
		const b = off();
		b.onActivated(1, 4); // not kept while off
		b.turnOn({ 1: 4, 2: 9 });
		expect(b.state.savedFront).toEqual({ 1: 4, 2: 9 });
		const closing = b.onRemoved(1, 4);
		b.onActivated(1, 3); // Chrome picks the tab to the left of the last
		await closing;
		expect(b.activated).toEqual([1]);
	});

	test("turned off: the front tabs are forgotten, in storage too", async () => {
		const b = on();
		b.turnOff();
		expect(b.state.savedFront).toBeNull();
		b.onActivated(1, 3);
		expect(b.state.savedFront).toBeNull();
		const closing = b.onRemoved(1, 3);
		b.onActivated(1, 4);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([4, 1, 9, 2]);
	});

	test("turned off while the front tab closes: Chrome's pick stays", async () => {
		const b = on();
		const closing = b.onRemoved(1, 1);
		b.turnOff();
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([2, 4, 9, 3]);
	});
});

describe("the service worker", () => {
	test("woke for the closing: the saved front tab counts", async () => {
		// Chrome stopped the worker while tab 1 was in front; by the time it
		// starts again tab 1 is gone and Chrome's pick, 2, is in front.
		const b = browser({ 1: [2, 3, 4], 2: [9] }, [4, 9, 2, 3], { 1: 2, 2: 9 }, { 1: 1, 2: 9 });
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([4]);
		b.onActivated(1, 4);
		expect(b.state.stack).toEqual([4, 9, 2, 3]);
	});

	test("front tabs are saved as they change", () => {
		const b = browser({ 1: [1, 2, 3], 2: [9] }, [1, 9, 2, 3], { 1: 1, 2: 9 });
		b.onActivated(1, 3);
		expect(b.state.savedFront).toEqual({ 1: 3, 2: 9 });
	});

	test("a saved front tab for a window that's gone is dropped", () => {
		const b = browser({ 1: [1, 2] }, [1, 2], { 1: 1 }, { 1: 1, 5: 50 });
		b.onActivated(1, 2);
		expect(b.state.savedFront).toEqual({ 1: 2 });
	});
});
