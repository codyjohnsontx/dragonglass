import { attr } from './delimiters';
import type { StoredMessage } from '../persistence/conversation';
import { baseName } from '../vault/paths';

/**
 * Brainstorm. Before drafting a beat the user asks for directions it could
 * take: the Brainstorm button runs one read-only turn on the open note or its
 * selection, with what is typed in the composer as the beat. The notes the
 * beat names go with it (`loreForScript`, as for a lore check), the model can
 * look up more, and it answers with a fenced block whose info string is
 * `pitches`, one record per direction (the same hand-over as a draft and a
 * lore check, for the same reasons: see decisions). `parsePitches` lifts the
 * records out at the end of the turn, bounds them and wants 3 to 5; `core`
 * stores the result on the assistant message as a `BrainstormRecord`. With 3
 * to 5 pitches the chat shows them as cards; with fewer it shows what the
 * model said around its block as a plain reply and a line saying so.
 *
 * Draft this and Combine do not draft anything themselves: they send a draft
 * request built from the chosen pitches (`pitchDraftRequest`) through the
 * usual send, so the lookup, the draft card, its versions and Insert are the
 * ones every draft has. "combine 2 and 4" typed in the chat (`parseCombine`)
 * is the same request for the latest pitches (`latestPitches`).
 */

/** One direction a beat could take. */
export interface Pitch {
	/** A few words that name the direction. */
	title: string;
	/** A sentence or two: what happens. */
	text: string;
}

/** Stored on the reply that ends a brainstorm. */
export interface BrainstormRecord {
	/** The note the pitches are for. */
	scriptPath: string;
	/** 3 to 5 pitches, or none when the reply held too few: the chat then shows a plain reply and a line saying so. */
	pitches: Pitch[];
}

/** What a brainstorm is asked about. */
export interface BrainstormSubject {
	/** The note open at the click. */
	path: string;
	/** Its selection, when there is one: the beat, in place of the whole note. */
	selection: string | null;
	/** What the user typed with the request. */
	beat: string | null;
}

export const MIN_PITCHES = 3;
export const MAX_PITCHES = 5;
/** A title is a few words; a longer one is cut at a word. */
export const MAX_TITLE_CHARS = 80;
/** A pitch is a sentence or two; a longer one is cut at a sentence end, else at a word. */
export const MAX_PITCH_CHARS = 400;

type PitchField = 'title' | 'pitch';

const OPEN_FENCE = /^```pitches\s*$/i;
const CLOSE_FENCE = '```';
/** Any other code block's opening line, as Markdown reads one: three or more backticks or tildes, and no backtick after a backtick run. */
const OTHER_FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
/** `TITLE:` or `PITCH:` as models write them: numbered, in a list, bold, in any case. */
const FIELD = /^[\s>*_#-]*(?:\d+[.)]\s*)?[*_]*(title|pitch)[*_]*\s*:[*_]*\s*(.*)$/i;

/**
 * The pitches of a reply, or null when it does not hold `MIN_PITCHES` of
 * them: no block, an unterminated one (a stopped turn) or too few records
 * with both a title and a pitch. Only the reply's first pitches block is
 * read, the one block the rules ask for, and not one quoted inside another
 * code block. A record starts at its TITLE and a
 * field runs on to the next label, so a wrapped sentence loses nothing. A
 * repeated title is the same direction twice and counts once; past
 * `MAX_PITCHES` the rest are dropped.
 */
export function parsePitches(content: string): Pitch[] | null {
	const lines = content.split(/\r?\n/);
	const block = pitchBlock(lines);
	if (!block || block.close < 0) return null;
	return boundPitches(blockRecords(lines.slice(block.open + 1, block.close)).map((r) => ({ title: r.title ?? '', text: r.pitch ?? '' })));
}

/**
 * Where a reply's first pitches block is: its opening line and its closing
 * line, `close` -1 for a block never closed; null without one. Another code
 * block is stepped over whole, to the end of the reply when it is never
 * closed: a pitches block inside it is a quoted example, not an answer, and
 * cards made from it, or its lines taken out of the reply, would misquote
 * the model.
 */
function pitchBlock(lines: readonly string[]): { open: number; close: number } | null {
	for (let i = 0; i < lines.length; i++) {
		if (OPEN_FENCE.test(lines[i]!)) return { open: i, close: lines.findIndex((l, j) => j > i && l.trimEnd() === CLOSE_FENCE) };
		const fence = OTHER_FENCE.exec(lines[i]!);
		if (!fence) continue;
		const mark = fence[1] ?? fence[2]!;
		const end = lines.findIndex((l, j) => j > i && closesFence(l, mark));
		if (end < 0) return null;
		i = end;
	}
	return null;
}

/** Whether `line` ends the code block opened with `mark`: at least as many of the same character and nothing after them. */
function closesFence(line: string, mark: string): boolean {
	const run = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
	return run !== undefined && run[0] === mark[0] && run.length >= mark.length;
}

/**
 * The pitches as cards may show them, or null when fewer than `MIN_PITCHES`
 * are left: each as plain text within its length, one with no title or no
 * text dropped, a repeated title counted once, and past `MAX_PITCHES` the
 * rest dropped. The one rule for a parsed reply and for a stored record.
 */
export function boundPitches(candidates: readonly Pitch[]): Pitch[] | null {
	const pitches: Pitch[] = [];
	const titles = new Set<string>();
	for (const c of candidates) {
		const title = cut(plain(c.title, true), MAX_TITLE_CHARS, false);
		const text = cut(plain(c.text, false), MAX_PITCH_CHARS, true);
		if (!title || !text || titles.has(title.toLowerCase())) continue;
		titles.add(title.toLowerCase());
		pitches.push({ title, text });
	}
	return pitches.length < MIN_PITCHES ? null : pitches.slice(0, MAX_PITCHES);
}

/**
 * A reply without the pitches block `parsePitches` reads: what the chat shows
 * of a brainstorm that gave too few pitches. Records short of a set of cards
 * are not shown as raw text either; whatever else the model said is. A block
 * never closed goes to the end of the reply.
 */
export function withoutPitchBlock(content: string): string {
	const lines = content.split(/\r?\n/);
	const block = pitchBlock(lines);
	const kept = block ? [...lines.slice(0, block.open), ...(block.close < 0 ? [] : lines.slice(block.close + 1))] : lines;
	return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The text of a reply shown as a plain reply: its content, without the pitches block of a brainstorm that gave too few for cards. */
export function shownReply(m: StoredMessage): string {
	return m.brainstorm?.pitches.length === 0 ? withoutPitchBlock(m.content) : m.content;
}

/** The labelled fields of one block's records, as written. */
function blockRecords(body: string[]): Array<Partial<Record<PitchField, string>>> {
	const records: Array<Partial<Record<PitchField, string>>> = [];
	let field: PitchField | null = null;
	for (const raw of body) {
		const m = FIELD.exec(raw);
		const text = raw.trim();
		if (m) {
			field = m[1]!.toLowerCase() as PitchField;
			if (field === 'title' || records.length === 0) records.push({});
			records[records.length - 1]![field] = m[2]!.trim();
		} else if (/^-{3,}$/.test(text)) {
			field = null;
		} else if (text && field) {
			const record = records[records.length - 1]!;
			record[field] = `${record[field] ?? ''} ${text}`.trim();
		}
	}
	return records;
}

/** A value wrapped whole in single emphasis or in one pair of quotes, with no mark of the same kind inside. */
const WRAPPED = /^\*([^*]+)\*$|^_([^_]+)_$|^"([^"]*)"$|^“([^“”]*)”$/;

/**
 * A value as plain text on one line: [[links]] as the words they show,
 * without emphasis marks or the emphasis and quotes a model wraps around it,
 * and for a `title` without the punctuation after it. The steps repeat until
 * nothing changes, so the result is the same whichever way they are nested
 * and cleaning it again changes nothing.
 */
function plain(value: string, title: boolean): string {
	for (let text = value; ; ) {
		let next = text
			.replace(/\[\[([^\]|\n]*)(?:\|([^\]\n]*))?\]\]/g, (_, target: string, alias?: string) => alias?.trim() || baseName(target.split('#')[0]!.trim()))
			.replace(/\*\*|__|`/g, '')
			.replace(/\s+/g, ' ')
			.trim();
		const wrapped = WRAPPED.exec(next);
		if (wrapped) next = wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? wrapped[4] ?? '';
		if (title) next = next.replace(/[.:;,]+$/, '');
		if (next === text) return text;
		text = next;
	}
}

/** `text` within `max` characters: whole when it fits, else cut after its last sentence that does (`sentences`), else at a word, with an ellipsis. */
function cut(text: string, max: number, sentences: boolean): string {
	if (text.length <= max) return text;
	const head = text.slice(0, max);
	const end = sentences ? Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? ')) : -1;
	if (end > 0) return head.slice(0, end + 1);
	const space = head.lastIndexOf(' ');
	return `${head.slice(0, space > max / 2 ? space : max - 1).trimEnd()}…`;
}

/** The latest reply of the conversation that holds pitches, which a typed "combine 2 and 4" means. */
export function latestPitches(messages: readonly StoredMessage[]): { messageId: string; pitches: Pitch[] } | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.brainstorm && m.brainstorm.pitches.length > 0) return { messageId: m.id, pitches: m.brainstorm.pitches };
	}
	return null;
}

/** "combine 2 and 4", "combine 1, 3 and 5": the whole message, nothing else in it. */
const COMBINE = /^combine\s+(\d+(?:\s*,\s*\d+)*\s+and\s+\d+)$/i;

/**
 * The pitch numbers a typed combine names, ascending, or null when the
 * message is not one: anything but the word, the numbers, the commas and
 * the "and" before the last, or fewer than two different numbers. Whether the numbers exist is
 * the caller's to check, against the pitches it has.
 */
export function parseCombine(text: string): number[] | null {
	const m = COMBINE.exec(text.trim());
	if (!m) return null;
	const numbers = [...new Set((m[1]!.match(/\d+/g) ?? []).map(Number))].sort((a, b) => a - b);
	return numbers.length >= 2 && numbers[0]! >= 1 ? numbers : null;
}

/** "2 and 4", "1, 3 and 5". */
export function listNumbers(numbers: readonly number[]): string {
	if (numbers.length <= 1) return numbers.join('');
	return `${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
}

/** The user message of a brainstorm, shown in the chat and sent to the model. */
export function brainstormRequest(subject: BrainstormSubject): string {
	const name = baseName(subject.path);
	const beat = subject.beat?.trim();
	const about = subject.selection ? `the selection in ${name}` : beat ? `this beat in ${name}` : `what comes next in ${name}`;
	return beat ? `Brainstorm directions for ${about}: ${beat}` : `Brainstorm directions for ${about}.`;
}

/**
 * The draft request Draft this and Combine send, shown in the chat as the
 * user's message: the chosen pitches in full, so the draft does not depend on
 * the model finding them further back. `numbers` are 1-based, as on the
 * cards; null when one of them names no pitch.
 */
export function pitchDraftRequest(pitches: readonly Pitch[], numbers: readonly number[]): string | null {
	const chosen = numbers.map((n) => pitches[n - 1]);
	if (chosen.length === 0 || chosen.some((p) => p === undefined)) return null;
	const [only] = chosen;
	if (only && chosen.length === 1) return `Draft the scene for this pitch:\n\n${only.title}: ${only.text}`;
	const listed = chosen.map((p, i) => `${numbers[i]}. ${p!.title}: ${p!.text}`);
	return `Draft one scene that combines pitches ${listNumbers(numbers)}:\n\n${listed.join('\n')}`;
}

/** The rules of a brainstorm turn, in place of the drafting rules. `canon` names the canon note when it was sent. */
export function brainstormRules(scriptPath: string, toolsEnabled: boolean, canon: string | null): string[] {
	const script = attr(baseName(scriptPath));
	return [
		'',
		`Brainstorm (the user is writing a screenplay, [[${script}]] is the script and the vault holds its lore; they asked for directions a beat could take, before any drafting):`,
		toolsEnabled
			? '- The notes for the names in the request are attached. Read them first. For anyone or anything else the beat involves, use search_notes, read_note and related_notes before you answer.'
			: '- Work from the notes attached, and pitch nothing that depends on lore you were not shown.',
		`- Pitch ${MIN_PITCHES} to ${MAX_PITCHES} directions that differ in what happens or whose moment it is, not in wording. Each must fit the lore in the notes and what the script has set up.`,
		...(canon ? [`- The sequel canon note [[${attr(canon)}]], in the <<<canon>>> block, records deliberate changes to the original lore. It overrides every other note: where they differ, pitch from what it says.`] : []),
		'- Do not draft: no scene headings and no dialogue. The user picks a pitch, or combines some, and asks for the scene then.',
		'- Your reply is one fenced block that opens with ```pitches and closes with ```, and nothing else. Write one record per direction, with a blank line between records:',
		'```pitches',
		'TITLE: a few words that name the direction',
		'PITCH: one or two sentences saying what happens and what it changes',
		'```',
	];
}
