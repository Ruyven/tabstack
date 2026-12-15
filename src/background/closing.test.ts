import { describe, expect, test } from "bun:test";
import { CLOSE_GAP, createCloseRedirect } from "./closing";
import { putFirst } from "./stack";

// A browser with tabs in windows, a stack kept the way index.ts keeps it,
// and Chrome's own pick when the front tab closes.
function browser(windows: Record<number, number[]>, stack: number[], front: Record<number, number>) {
	let now = 1_000_000;
	const tabsIn = new Map(Object.entries(windows).map(([w, ids]) => [Number(w), [...ids]]));
	const usedAt = new Map<number, number>();
	const activated: number[] = [];
	const state = { stack: [...stack] };

	const r = createCloseRedirect({
		stack: () => state.stack,
		setStack: (s) => (state.stack = s),
		usedAt: (id) => usedAt.get(id),
		setUsedAt: (id, at) => (at == null ? usedAt.delete(id) : usedAt.set(id, at)),
		touch: (id) => {
			usedAt.set(id, now);
			state.stack = putFirst(state.stack, id);
		},
		activate: async (id) => {
			activated.push(id);
		},
		tabsIn: async (w) => tabsIn.get(w) ?? [],
		now: () => now,
	});
	for (const [w, id] of Object.entries(front)) r.seed(Number(w), id);

	// What index.ts does on each event.
	const onActivated = (w: number, id: number) => {
		if (r.activated(w, id)) {
			usedAt.set(id, now);
			state.stack = putFirst(state.stack, id);
		}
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
	return {
		state,
		activated,
		onActivated,
		onRemoved,
		tick: (ms: number) => (now += ms),
	};
}

describe("closing the tab in front", () => {
	// window 1 holds 1..4 left to right; used 2, then 4, last 1 (in front)
	const setup = () => browser({ 1: [1, 2, 3, 4], 2: [9] }, [1, 4, 9, 2, 3], { 1: 1, 2: 9 });

	test("closing heard before Chrome's pick: goes back to the tab used before", async () => {
		const b = setup();
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2); // Chrome picks the tab to the right
		await closing;
		expect(b.activated).toEqual([4]);
		b.onActivated(1, 4); // our activation arriving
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

	test("Chrome's pick heard first: it's taken off the top again", async () => {
		const b = setup();
		b.onActivated(1, 2);
		expect(b.state.stack[0]).toBe(2);
		await b.onRemoved(1, 1);
		expect(b.activated).toEqual([4]);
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

	test("a switch long after a closing isn't taken for Chrome's pick", async () => {
		const b = setup();
		b.onActivated(1, 2);
		b.tick(CLOSE_GAP + 1);
		await b.onRemoved(1, 1);
		expect(b.activated).toEqual([]);
	});

	test("the last tab in the window closing: Chrome's pick stays", async () => {
		const b = browser({ 1: [1, 2], 2: [9] }, [1, 9, 2], { 1: 1, 2: 9 });
		const closing = b.onRemoved(1, 1);
		b.onActivated(1, 2);
		await closing;
		expect(b.activated).toEqual([]);
		expect(b.state.stack).toEqual([2, 9]);
	});
});
