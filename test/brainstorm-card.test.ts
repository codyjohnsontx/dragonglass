import { describe, expect, it } from 'vitest';
import type { Pitch } from '../src/agent/brainstorm';
import { renderBrainstormCard } from '../src/ui/brainstorm-card';

/** The few element methods the card calls, Obsidian's helpers included, so it can be drawn and clicked without a browser. */
class FakeEl {
	readonly children: FakeEl[] = [];
	readonly classes = new Set<string>();
	text: string;
	disabled = false;
	checked = false;
	private readonly listeners = new Map<string, Array<() => void>>();

	constructor(readonly tag: string, o: { cls?: string; text?: string } = {}) {
		for (const c of (o.cls ?? '').split(' ').filter(Boolean)) this.classes.add(c);
		this.text = o.text ?? '';
	}
	empty(): void {
		this.children.length = 0;
	}
	addClass(cls: string): void {
		this.classes.add(cls);
	}
	toggleClass(cls: string, on: boolean): void {
		if (on) this.classes.add(cls);
		else this.classes.delete(cls);
	}
	createEl(tag: string, o?: { cls?: string; text?: string }): FakeEl {
		const el = new FakeEl(tag, o);
		this.children.push(el);
		return el;
	}
	createDiv(o?: { cls?: string; text?: string }): FakeEl {
		return this.createEl('div', o);
	}
	createSpan(o?: { cls?: string; text?: string }): FakeEl {
		return this.createEl('span', o);
	}
	appendText(text: string): void {
		this.text += text;
	}
	addEventListener(type: string, listener: () => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	fire(type: string): void {
		for (const listener of this.listeners.get(type) ?? []) listener();
	}
	/** Every element under this one with the class, in document order. */
	all(cls: string): FakeEl[] {
		return this.children.flatMap((c) => [...(c.classes.has(cls) ? [c] : []), ...c.all(cls)]);
	}
}

const PITCHES: Pitch[] = [
	{ title: 'The order she never delivers', text: 'Mira burns the order.' },
	{ title: 'Ash on the ledger', text: 'Kael finds his name struck from the rolls.' },
	{ title: 'The recruits choose', text: 'The recruits bar the barracks door.' },
	{ title: 'Back through the old gates', text: 'Kael walks out at dawn.' },
];

/** The cards drawn into a fake element, with the user's moves: tick a pitch's Combine box, find the Combine button. */
function draw(busy: () => boolean, picked = new Set<number>()) {
	const root = new FakeEl('div');
	const drafted: number[][] = [];
	renderBrainstormCard(root as unknown as HTMLElement, { pitches: PITCHES, picked, busy, draft: (numbers) => drafted.push(numbers) });
	const box = (number: number): FakeEl => root.all('dg-pitch-pick')[number - 1]!.children[0]!;
	return {
		root,
		drafted,
		box,
		tick: (number: number): void => {
			box(number).checked = !box(number).checked;
			box(number).fire('change');
		},
		combine: (): FakeEl | undefined => root.all('dg-pitch-combine')[0],
	};
}

describe('renderBrainstormCard', () => {
	it('draws one card per pitch and a Combine button once two are ticked', () => {
		const card = draw(() => false);
		expect(card.root.all('dg-pitch')).toHaveLength(4);
		expect(card.root.all('dg-pitch-draft').map((b) => b.disabled)).toEqual([false, false, false, false]);
		expect(card.combine()).toBeUndefined();
		card.tick(2);
		expect(card.combine()).toBeUndefined();
		card.tick(4);
		expect(card.combine()?.text).toBe('Combine 2 and 4');
		card.combine()!.fire('click');
		expect(card.drafted).toEqual([[2, 4]]);
		card.root.all('dg-pitch-draft')[0]!.fire('click');
		expect(card.drafted).toEqual([[2, 4], [1]]);
	});

	it('holds every action, a Combine button already there included, when drawn while a turn runs', () => {
		const card = draw(() => true, new Set([1, 3]));
		expect(card.root.all('dg-pitch-draft').every((b) => b.disabled)).toBe(true);
		expect([1, 2, 3, 4].every((n) => card.box(n).disabled)).toBe(true);
		expect(card.combine()?.disabled).toBe(true);
	});

	it('does not hold a Combine button made after the turn the cards were drawn under has ended', () => {
		// The cards of one conversation, opened while another conversation's turn runs.
		let running = true;
		const card = draw(() => running);
		// That turn ends; the view releases the controls on screen (setPitchActionsBusy).
		running = false;
		for (const n of [1, 2, 3, 4]) card.box(n).disabled = false;
		card.tick(1);
		card.tick(3);
		expect(card.combine()?.text).toBe('Combine 1 and 3');
		expect(card.combine()?.disabled).toBe(false);
		card.combine()!.fire('click');
		expect(card.drafted).toEqual([[1, 3]]);
	});
});
