import { setIcon } from 'obsidian';
import { listNumbers, MAX_PITCHES, MIN_PITCHES, type Pitch } from '../agent/brainstorm';

/**
 * The result of a brainstorm: one header row, then each pitch as a card with
 * its number, title and a sentence or two, Draft this and a Combine tick.
 * With two or more ticked, one button under the cards drafts them together.
 * Every control is a native button or checkbox, so the cards work by
 * keyboard as they are.
 */

export interface BrainstormCardOptions {
	/** 3 to 5 pitches. */
	pitches: readonly Pitch[];
	/** The numbers ticked for combining, kept by the view so a redraw keeps them. */
	picked: Set<number>;
	/** A turn is running, so nothing can be sent: the actions wait. */
	busy: boolean;
	/** Draft from the pitches with these numbers, as shown on the cards. */
	draft: (numbers: number[]) => void;
}

export function renderBrainstormCard(container: HTMLElement, opts: BrainstormCardOptions): void {
	container.empty();
	container.addClass('dg-pitches');

	const header = container.createDiv({ cls: 'dg-pitches-header' });
	setIcon(header.createSpan({ cls: 'dg-pitches-icon' }), 'lightbulb');
	header.createSpan({ text: 'Brainstorm' });

	const list = container.createEl('ol', { cls: 'dg-pitch-list' });
	const footer = container.createDiv({ cls: 'dg-pitches-footer' });
	const controls: Array<HTMLButtonElement | HTMLInputElement> = [];
	const send = (numbers: number[]): void => {
		for (const c of controls) c.disabled = true;
		opts.draft(numbers);
	};

	/** The combine button, there while two or more are ticked. Only the footer is redrawn, so the tick just made keeps the focus. */
	const drawFooter = (): void => {
		footer.empty();
		const numbers = [...opts.picked].sort((a, b) => a - b);
		footer.toggleClass('is-empty', numbers.length < 2);
		if (numbers.length < 2) return;
		const combine = footer.createEl('button', { cls: 'mod-cta dg-pitch-combine', text: `Combine ${listNumbers(numbers)}`, attr: { 'aria-label': `Draft one scene that combines pitches ${listNumbers(numbers)}` } });
		combine.disabled = opts.busy;
		controls.push(combine);
		combine.addEventListener('click', () => send(numbers));
	};

	opts.pitches.forEach((pitch, i) => {
		const number = i + 1;
		const item = list.createEl('li', { cls: 'dg-pitch' });
		const title = item.createDiv({ cls: 'dg-pitch-title' });
		title.createSpan({ cls: 'dg-pitch-number', text: String(number) });
		title.createSpan({ text: pitch.title });
		item.createDiv({ cls: 'dg-pitch-text', text: pitch.text });

		const actions = item.createDiv({ cls: 'dg-pitch-actions' });
		const draft = actions.createEl('button', { cls: 'dg-pitch-draft', text: 'Draft this', attr: { 'aria-label': `Draft the scene for pitch ${number}: ${pitch.title}` } });
		draft.disabled = opts.busy;
		draft.addEventListener('click', () => send([number]));

		const pick = actions.createEl('label', { cls: 'dg-pitch-pick' });
		const box = pick.createEl('input', { type: 'checkbox', attr: { 'aria-label': `Combine pitch ${number} with others` } });
		pick.appendText('Combine');
		box.checked = opts.picked.has(number);
		box.disabled = opts.busy;
		item.toggleClass('is-picked', box.checked);
		box.addEventListener('change', () => {
			if (box.checked) opts.picked.add(number);
			else opts.picked.delete(number);
			item.toggleClass('is-picked', box.checked);
			drawFooter();
		});
		controls.push(draft, box);
	});
	drawFooter();
}

export interface BrainstormRetryOptions {
	/** Offer Retry: only on the conversation's last turn, since a later turn has moved on. */
	canRetry: boolean;
	busy: boolean;
	retry: () => void;
}

/** Under a brainstorm reply that held too few pitches for cards: one line saying so, and Retry. */
export function renderBrainstormRetry(parent: HTMLElement, opts: BrainstormRetryOptions): void {
	const row = parent.createDiv({ cls: 'dg-pitches-failed' });
	row.createSpan({ text: `The model did not answer with ${MIN_PITCHES} to ${MAX_PITCHES} pitches.` });
	if (!opts.canRetry) return;
	const retry = row.createEl('button', { cls: 'dg-pitch-retry', text: 'Retry', attr: { 'aria-label': 'Ask for the pitches again' } });
	retry.disabled = opts.busy;
	retry.addEventListener('click', () => {
		retry.disabled = true;
		opts.retry();
	});
}

/** Hold or release every pitch action under `root`: a turn began or ended while the cards stayed on screen. */
export function setPitchActionsBusy(root: HTMLElement, busy: boolean): void {
	root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('.dg-pitches button, .dg-pitches input, .dg-pitch-retry').forEach((c) => (c.disabled = busy));
}
