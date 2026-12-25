import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	boundPitches,
	brainstormRequest,
	latestPitches,
	listNumbers,
	MAX_PITCH_CHARS,
	MAX_PITCHES,
	MAX_TITLE_CHARS,
	parseCombine,
	parsePitches,
	Pitch,
	pitchDraftRequest,
	withoutPitchBlock,
} from '../src/agent/brainstorm';
import { buildSystemPrompt, ContextItem } from '../src/agent/context';
import { draftVersions } from '../src/agent/drafting';
import { answerSources } from '../src/agent/sources';
import { sanitizeConversation, StoredMessage } from '../src/persistence/conversation';
import { FetchHttpClient } from '../src/providers/http';
import { OllamaProvider } from '../src/providers/ollama';
import { coreOver, read, say } from './core-harness';
// @ts-expect-error plain JS module
import { startFakeServer } from './fake-server/server.mjs';

const PITCHES: Pitch[] = [
	{ title: 'The order she never delivers', text: 'Mira burns the Council\'s order before Kael can read it.' },
	{ title: 'Ash on the ledger', text: 'Kael finds his name struck from the rolls. He confronts Mira, who signed the page.' },
	{ title: 'The recruits choose', text: 'The recruits bar the barracks door themselves.' },
	{ title: 'Back through the old gates', text: 'Kael walks out at dawn and Mira follows.' },
];
const record = (p: Pitch) => `TITLE: ${p.title}\nPITCH: ${p.text}`;
const block = (pitches: readonly Pitch[]) => `\`\`\`pitches\n${pitches.map(record).join('\n\n')}\n\`\`\``;

describe('parsePitches', () => {
	it('reads one pitch per record', () => {
		expect(parsePitches(block(PITCHES))).toEqual(PITCHES);
	});

	it('wants at least three pitches: no block, a stopped block or too few records is no result', () => {
		expect(parsePitches('Which scene do you mean?')).toBeNull();
		expect(parsePitches(`\`\`\`pitches\n${PITCHES.map(record).join('\n\n')}`)).toBeNull();
		expect(parsePitches(block(PITCHES.slice(0, 2)))).toBeNull();
		expect(parsePitches('```pitches\n```')).toBeNull();
		expect(parsePitches(block(PITCHES.slice(0, 3)))).toHaveLength(3);
	});

	it('does not count a record without a title or without a pitch', () => {
		const reply = `\`\`\`pitches\n${record(PITCHES[0]!)}\n\nTITLE: Only a title\n\n${record(PITCHES[1]!)}\n\nPITCH: Only a pitch, joined to nothing.\n\`\`\``;
		expect(parsePitches(reply)).toBeNull();
		expect(parsePitches(reply.replace('PITCH: Only a pitch, joined to nothing.', record(PITCHES[2]!)))?.map((p) => p.title)).toEqual([PITCHES[0]!.title, PITCHES[1]!.title, PITCHES[2]!.title]);
	});

	it('keeps the first five of a longer list', () => {
		const seven = Array.from({ length: 7 }, (_, i) => ({ title: `Direction ${i + 1}`, text: 'Something happens.' }));
		const pitches = parsePitches(block(seven));
		expect(pitches).toHaveLength(MAX_PITCHES);
		expect(pitches?.map((p) => p.title)).toEqual(['Direction 1', 'Direction 2', 'Direction 3', 'Direction 4', 'Direction 5']);
	});

	it('counts a repeated title once', () => {
		const repeated = [PITCHES[0]!, { ...PITCHES[0]!, title: PITCHES[0]!.title.toUpperCase() }, PITCHES[1]!];
		expect(parsePitches(block(repeated))).toBeNull();
		expect(parsePitches(block([...repeated, PITCHES[2]!]))?.map((p) => p.title)).toEqual([PITCHES[0]!.title, PITCHES[1]!.title, PITCHES[2]!.title]);
	});

	it('cuts a title at a word and a pitch at a sentence, so a card stays a card', () => {
		const longTitle = `${'A very long title that keeps going '.repeat(5)}on`;
		const longPitch = `First sentence stays. ${'Second sentence runs on and on without ever reaching a stop '.repeat(10)}`;
		const noStop = 'word '.repeat(200);
		const pitches = parsePitches(block([{ title: longTitle, text: longPitch }, { title: 'No stop', text: noStop }, PITCHES[0]!]))!;
		expect(pitches[0]!.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
		// Cut between words: what is left, without the ellipsis, is the start of the title up to a space.
		expect(pitches[0]!.title).toMatch(/\w…$/);
		expect(longTitle.startsWith(`${pitches[0]!.title.slice(0, -1)} `)).toBe(true);
		expect(pitches[0]!.text).toBe('First sentence stays.');
		expect(pitches[1]!.text.length).toBeLessThanOrEqual(MAX_PITCH_CHARS);
		expect(pitches[1]!.text).toMatch(/word…$/);
	});

	it('takes what small models write around the fields', () => {
		const messy = [
			'Here are some directions:',
			'',
			'```pitches  ',
			'1. **TITLE:** "The order she never delivers."',
			'**Pitch**: Mira burns the order',
			'before [[Characters/Kael.md|the captain]] can read it.',
			'---',
			'- title: Ash on the ledger',
			'- pitch: [[Kael]] finds his name struck from the rolls in [[Places/Ashfall]].',
			'',
			'### Title: `The recruits choose`',
			'PITCH:',
			'The recruits bar the door.',
			'```  ',
		].join('\n');
		expect(parsePitches(messy)).toEqual([
			{ title: 'The order she never delivers', text: 'Mira burns the order before the captain can read it.' },
			{ title: 'Ash on the ledger', text: 'Kael finds his name struck from the rolls in Ashfall.' },
			{ title: 'The recruits choose', text: 'The recruits bar the door.' },
		]);
	});

	it('takes a title or pitch wrapped in single emphasis as plain text, and as the same direction', () => {
		const reply = block([
			{ title: '*The order she never delivers*', text: '_Mira burns the order._' },
			{ title: 'The order she never delivers', text: 'Again.' },
			{ title: '_Ash on the ledger_', text: 'Kael finds his *own* name struck.' },
			PITCHES[2]!,
		]);
		expect(parsePitches(reply)).toEqual([
			{ title: 'The order she never delivers', text: 'Mira burns the order.' },
			{ title: 'Ash on the ledger', text: 'Kael finds his *own* name struck.' },
			PITCHES[2],
		]);
	});

	it('takes emphasis and quotes off whichever way round they are nested, and keeps the same cards when stored', () => {
		const reply = block([
			{ title: '"*The order she never delivers*"', text: '*"Mira burns the order."*' },
			{ title: 'The order she never delivers', text: 'Again.' },
			{ title: '_“Ash on the ledger”_', text: 'Kael finds his name struck.' },
			PITCHES[2]!,
		]);
		const pitches = parsePitches(reply);
		expect(pitches).toEqual([
			{ title: 'The order she never delivers', text: 'Mira burns the order.' },
			{ title: 'Ash on the ledger', text: 'Kael finds his name struck.' },
			PITCHES[2],
		]);
		const stored = sanitizeConversation({ id: 'c', messages: [{ id: 'a', role: 'assistant', content: reply, brainstorm: { scriptPath: 'S.md', pitches } }] });
		expect(stored?.messages[0]?.brainstorm?.pitches).toEqual(pitches);
	});

	it('leaves a value that opens and closes with two different quotations as written', () => {
		const lines = '"I never saw the order," Mira lies. Kael answers, "Then who signed it?"';
		const choice = '"Burn it" or "Keep it"';
		const curly = '“Burn it” or “Keep it”';
		const pitches = parsePitches(block([{ title: choice, text: lines }, { title: curly, text: lines }, PITCHES[2]!]));
		expect(pitches).toEqual([{ title: choice, text: lines }, { title: curly, text: lines }, PITCHES[2]]);
	});

	it('takes the punctuation after a wrapped title off with the wrapping, and keeps the same cards when stored', () => {
		const reply = block([
			{ title: '*Ash on the ledger*.', text: 'Kael finds his name struck.' },
			{ title: '"The order she never delivers":', text: 'Mira burns the order.' },
			{ title: 'Ash on the ledger', text: 'Again.' },
			PITCHES[2]!,
		]);
		const pitches = parsePitches(reply);
		expect(pitches).toEqual([
			{ title: 'Ash on the ledger', text: 'Kael finds his name struck.' },
			{ title: 'The order she never delivers', text: 'Mira burns the order.' },
			PITCHES[2],
		]);
		const stored = sanitizeConversation({ id: 'c', messages: [{ id: 'a', role: 'assistant', content: reply, brainstorm: { scriptPath: 'S.md', pitches } }] });
		expect(stored?.messages[0]?.brainstorm?.pitches).toEqual(pitches);
	});

	it.each([
		'*Ash on the ledger*.',
		'"The order":',
		'"*The order*",',
		'*"The order"*;',
		'_“Ash”_.',
		'*X.*',
		'"*X*."',
		'`*X*`.',
		'"X".,',
		'  "  *X*  "  ,',
		"[[Characters/Kael.md|Kael]]'s *choice*.",
		'**[[Kael]]**.',
		'"[[Kael]]".',
		'*[[Places/Ashfall]]*:',
		'[[Places/Ashfall#Gates|"the gates"]].',
		'"Burn it" or "Keep it".',
		'"I never saw it," Mira lies. "Then who signed it?"',
		'*Mira burns it.*',
		`*${'word '.repeat(30)}*.`,
		`"${'A sentence here. '.repeat(40)}"`,
		`_${'"quoted" and *marked* '.repeat(30)}_`,
	])('bounds %j to a pitch that bounding again leaves as it is', (value) => {
		const fillers = [{ title: 'Filler one', text: 'Nothing happens.' }, { title: 'Filler two', text: 'Nothing again.' }];
		const once = boundPitches([{ title: value, text: value }, ...fillers])!;
		expect(once).toHaveLength(3);
		expect(boundPitches(once)).toEqual(once);
	});

	it('reads only the first pitches block of a reply', () => {
		expect(parsePitches(`${block(PITCHES.slice(0, 2))}\n\nAnd two more:\n\n${block(PITCHES.slice(2))}`)).toBeNull();
		expect(parsePitches(`${block(PITCHES.slice(0, 3))}\n\nOne more:\n\n${block(PITCHES.slice(3))}`)).toEqual(PITCHES.slice(0, 3));
		expect(parsePitches(`${block(PITCHES)}\n\n\`\`\`pitches\n${record(PITCHES[0]!)}`)).toEqual(PITCHES);
	});

	it('reads no pitches block quoted inside another code block', () => {
		// A reply that shows the format as an example has not pitched anything.
		for (const [open, close] of [['~~~~markdown', '~~~~'], ['````markdown', '````'], ['~~~', '~~~'], ['```markdown', '```']] as const) {
			expect(parsePitches(`For example:\n\n${open}\n${block(PITCHES)}\n${close}`), open).toBeNull();
		}
		// A longer run of the same mark, or the other mark, does not end the outer block; a shorter one neither.
		expect(parsePitches(`~~~~\n~~~\n${block(PITCHES)}\n~~~~`)).toBeNull();
		expect(parsePitches(`\`\`\`\`\n~~~~\n${block(PITCHES)}\n\`\`\`\``)).toBeNull();
		// An outer block never closed runs to the end of the reply.
		expect(parsePitches(`~~~~markdown\n${block(PITCHES)}`)).toBeNull();
	});

	it('reads the pitches block that follows another code block or a quoted example', () => {
		expect(parsePitches(`\`\`\`text\nnotes\n\`\`\`\n\n${block(PITCHES)}`)).toEqual(PITCHES);
		expect(parsePitches(`~~~\nnotes\n~~~~~\n\n${block(PITCHES)}`)).toEqual(PITCHES);
		expect(parsePitches(`The format:\n\n~~~~markdown\n${block(PITCHES.slice(0, 3))}\n~~~~\n\nThe pitches:\n\n${block(PITCHES)}`)).toEqual(PITCHES);
		// Backticks inside a line of prose do not open a block.
		expect(parsePitches(`\`\`\`not a fence\`\`\` in prose\n\n${block(PITCHES)}`)).toEqual(PITCHES);
	});

	it('reads no block but one opened with pitches', () => {
		expect(parsePitches(block(PITCHES).replace('```pitches', '```pitch'))).toBeNull();
		expect(parsePitches(block(PITCHES).replace('```pitches', '```'))).toBeNull();
		expect(parsePitches(block(PITCHES).replace('```pitches', '```PITCHES'))).toEqual(PITCHES);
	});
});

describe('withoutPitchBlock', () => {
	it('leaves what the model said around a block too short for cards, and nothing of the block', () => {
		const short = block(PITCHES.slice(0, 2));
		expect(withoutPitchBlock(short)).toBe('');
		expect(withoutPitchBlock(`Two ideas so far:\n\n${short}\n\nWhich beat do you mean?`)).toBe('Two ideas so far:\n\nWhich beat do you mean?');
		expect(withoutPitchBlock('Which beat do you mean?')).toBe('Which beat do you mean?');
	});

	it('drops a block that was never closed to the end of the reply, and keeps other code blocks', () => {
		expect(withoutPitchBlock(`Here:\n\n\`\`\`pitches\n${record(PITCHES[0]!)}`)).toBe('Here:');
		expect(withoutPitchBlock('```draft\nINT. GATE - DAY\n```')).toBe('```draft\nINT. GATE - DAY\n```');
	});

	it('leaves a pitches block quoted inside another code block where it is', () => {
		const example = `For example:\n\n~~~~markdown\n${block(PITCHES.slice(0, 2))}\n~~~~`;
		expect(withoutPitchBlock(example)).toBe(example);
		expect(withoutPitchBlock(`${example}\n\n${block(PITCHES.slice(0, 2))}\n\nWhich beat?`)).toBe(`${example}\n\nWhich beat?`);
	});

	it('takes out only the block the pitches are read from', () => {
		const second = block(PITCHES.slice(2));
		expect(withoutPitchBlock(`${block(PITCHES.slice(0, 2))}\n\nAnd two more:\n\n${second}`)).toBe(`And two more:\n\n${second}`);
	});
});

describe('parseCombine', () => {
	it.each([
		['combine 2 and 4', [2, 4]],
		['Combine 4 and 2', [2, 4]],
		['  COMBINE 2 AND 3  ', [2, 3]],
		['combine 1, 3 and 5', [1, 3, 5]],
		['combine 1,3 and 5', [1, 3, 5]],
	])('reads %s', (text, numbers) => {
		expect(parseCombine(text)).toEqual(numbers);
	});

	it.each(['combine 2', 'combine 2 and 2', 'combine 2 and 4.', 'combine 1, 3, and 5', 'combine 2,3', 'combine pitches 2 and 4', 'combine the cards 2 and 3', 'combine 2 & 4', 'combine 2 + 3', 'combine 2 with 3', 'combine 0 and 2', 'combine the two endings', 'combine 2 and 4 but darker', 'please combine 2 and 4', 'draft 2 and 4', 'combine 2 and 4\nand make it rain'])(
		'leaves %s to the model',
		(text) => {
			expect(parseCombine(text)).toBeNull();
		},
	);
});

describe('the requests a brainstorm sends', () => {
	it('names what the pitches are for', () => {
		expect(brainstormRequest({ path: 'Script/Scene 12.md', selection: null, beat: null })).toBe('Brainstorm directions for what comes next in Scene 12.');
		expect(brainstormRequest({ path: 'Script/Scene 12.md', selection: 'KAEL\nAgain.', beat: null })).toBe('Brainstorm directions for the selection in Scene 12.');
		expect(brainstormRequest({ path: 'Script/Scene 12.md', selection: null, beat: ' Kael learns of the order ' })).toBe('Brainstorm directions for this beat in Scene 12: Kael learns of the order');
		expect(brainstormRequest({ path: 'Script/Scene 12.md', selection: 'KAEL\nAgain.', beat: 'make it a farewell' })).toBe('Brainstorm directions for the selection in Scene 12: make it a farewell');
	});

	it('words Draft this as a draft request that carries the pitch', () => {
		expect(pitchDraftRequest(PITCHES, [2])).toBe(`Draft the scene for this pitch:\n\n${PITCHES[1]!.title}: ${PITCHES[1]!.text}`);
	});

	it('words a combine as one scene from the pitches chosen, under their numbers on the cards', () => {
		expect(pitchDraftRequest(PITCHES, [2, 4])).toBe(
			`Draft one scene that combines pitches 2 and 4:\n\n2. ${PITCHES[1]!.title}: ${PITCHES[1]!.text}\n4. ${PITCHES[3]!.title}: ${PITCHES[3]!.text}`,
		);
		expect(pitchDraftRequest(PITCHES, [1, 2, 3])).toMatch(/^Draft one scene that combines pitches 1, 2 and 3:/);
	});

	it('has no request for a number with no pitch', () => {
		expect(pitchDraftRequest(PITCHES, [5])).toBeNull();
		expect(pitchDraftRequest(PITCHES, [2, 9])).toBeNull();
		expect(pitchDraftRequest(PITCHES, [])).toBeNull();
	});

	it('lists numbers the way the Combine button reads', () => {
		expect(listNumbers([2, 4])).toBe('2 and 4');
		expect(listNumbers([1, 3, 5])).toBe('1, 3 and 5');
	});
});

describe('brainstorm rules in the system prompt', () => {
	const drafting = { format: 'fountain' as const, scriptNote: 'Script/Scene 12.md', sample: null };

	it('replace the drafting and citation rules for the turn', () => {
		const prompt = buildSystemPrompt({ toolsEnabled: true, maxCharsPerNote: 1000, drafting, brainstorm: 'Script/Scene 12.md' });
		expect(prompt).toContain('Brainstorm (the user is writing a screenplay, [[Scene 12]] is the script');
		expect(prompt).toContain('Pitch 3 to 5 directions');
		expect(prompt).toContain('```pitches\nTITLE: ');
		expect(prompt).toContain('use search_notes, read_note and related_notes before you answer');
		expect(prompt).not.toContain('Drafting scenes');
		expect(prompt).not.toContain('Cite sources');
	});

	it('say the canon note wins when it went with the send, and to stay with the notes when there are no tools', () => {
		const prompt = buildSystemPrompt({ toolsEnabled: false, maxCharsPerNote: 1000, drafting, brainstorm: 'Script/Scene 12.md', canon: 'Sequel canon' });
		expect(prompt).toContain('The sequel canon note [[Sequel canon]], in the <<<canon>>> block');
		expect(prompt).toContain('where they differ, pitch from what it says');
		expect(prompt).toContain('pitch nothing that depends on lore you were not shown');
		expect(prompt).not.toContain('search_notes, read_note');
	});

	it('leave a normal send with the drafting rules', () => {
		const prompt = buildSystemPrompt({ toolsEnabled: true, maxCharsPerNote: 1000, drafting });
		expect(prompt).toContain('Drafting scenes');
		expect(prompt).not.toContain('```pitches');
	});
});

let seq = 0;
function msg(role: StoredMessage['role'], content: string, extra: Partial<StoredMessage> = {}): StoredMessage {
	return { id: `m${++seq}`, role, content, createdAt: 0, ...extra };
}

describe('stored brainstorms', () => {
	const stored = (brainstorm: unknown) => sanitizeConversation({ id: 'c', messages: [{ id: 'a', role: 'assistant', content: 'x', brainstorm }] })?.messages[0]?.brainstorm;

	it('come back as they were saved', () => {
		const saved = { scriptPath: 'Script/Scene 12.md', pitches: PITCHES };
		expect(stored(saved)).toEqual(saved);
		expect(stored({ scriptPath: 'S.md', pitches: [] })).toEqual({ scriptPath: 'S.md', pitches: [] });
	});

	it('drop a malformed record, so the message shows as a plain reply', () => {
		expect(stored('pitches')).toBeUndefined();
		expect(stored({ pitches: PITCHES })).toBeUndefined();
		expect(stored({ scriptPath: 'S.md', pitches: 'none' })).toBeUndefined();
	});

	it('never come back as a short or long row of cards', () => {
		const broken = [PITCHES[0], { title: 'No text' }, { title: '', text: 'No title.' }, 7, PITCHES[1]];
		expect(stored({ scriptPath: 'S.md', pitches: broken })).toEqual({ scriptPath: 'S.md', pitches: [] });
		const seven = Array.from({ length: 7 }, (_, i) => ({ title: `Direction ${i + 1}`, text: 'Something happens.', extra: true }));
		expect(stored({ scriptPath: 'S.md', pitches: seven })?.pitches).toEqual(seven.slice(0, 5).map(({ title, text }) => ({ title, text })));
	});

	it('come back within the bounds a parsed reply has', () => {
		const repeated = [PITCHES[0], { ...PITCHES[0]!, title: PITCHES[0]!.title.toUpperCase() }, PITCHES[1]];
		expect(stored({ scriptPath: 'S.md', pitches: repeated })?.pitches).toEqual([]);
		const long = [{ title: `**${'Word '.repeat(40)}**`, text: `${'A sentence here. '.repeat(40)}` }, ...PITCHES.slice(1)];
		const [first] = stored({ scriptPath: 'S.md', pitches: long })?.pitches ?? [];
		expect(first?.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
		expect(first?.title).not.toContain('*');
		expect(first?.text.length).toBeLessThanOrEqual(MAX_PITCH_CHARS);
		expect(first?.text.endsWith('here.')).toBe(true);
	});

	it('the latest pitches of a conversation are what a typed combine means', () => {
		const first = msg('assistant', 'a', { brainstorm: { scriptPath: 'S.md', pitches: PITCHES.slice(0, 3) } });
		const second = msg('assistant', 'b', { brainstorm: { scriptPath: 'S.md', pitches: PITCHES } });
		const failed = msg('assistant', 'c', { brainstorm: { scriptPath: 'S.md', pitches: [] } });
		expect(latestPitches([msg('user', 'hello'), msg('assistant', 'hi')])).toBeNull();
		expect(latestPitches([first, second, failed, msg('user', 'combine 1 and 2')])).toEqual({ messageId: second.id, pitches: PITCHES });
	});
});

describe('the sources list of a brainstorm', () => {
	const PATHS: Record<string, string> = { Kael: 'Characters/Kael.md' };
	const resolve = (link: string) => (link.endsWith('.md') ? link : (PATHS[link] ?? null));
	const turn = (reply: StoredMessage) => [
		msg('user', 'Brainstorm directions for what comes next in Scene 12.', {
			sources: [
				{ kind: 'vault', path: 'Script/Scene 12.md', seen: 'full' },
				{ kind: 'vault', path: 'Characters/Kael.md', seen: 'full' },
				{ kind: 'vault', path: 'Sequel canon.md', seen: 'full' },
			],
		}),
		msg('assistant', '', { toolCalls: [{ id: 't', name: 'read_note', argumentsJson: '{}' }] }),
		msg('tool', 'Ashfall', { toolCallId: 't', toolName: 'read_note', sources: [{ kind: 'vault', path: 'Places/Ashfall.md', seen: 'full' }] }),
		reply,
	];

	it('lists what was sent and read for the pitches, without the script', () => {
		const reply = msg('assistant', block(PITCHES), { brainstorm: { scriptPath: 'Script/Scene 12.md', pitches: PITCHES } });
		const list = answerSources(turn(reply), {}, resolve).lists.get(reply.id);
		expect(list?.readFor).toBe('pitches');
		expect(list?.vault).toEqual([
			{ link: 'Kael', path: 'Characters/Kael.md', status: 'read' },
			{ link: 'Sequel canon', path: 'Sequel canon.md', status: 'read' },
			{ link: 'Ashfall', path: 'Places/Ashfall.md', status: 'read' },
		]);
	});

	it('lists only what a reply without pitches cites, like any reply', () => {
		const reply = msg('assistant', 'Kael distrusts the Council [[Kael]]. Which beat do you mean?', { brainstorm: { scriptPath: 'Script/Scene 12.md', pitches: [] } });
		const list = answerSources(turn(reply), {}, resolve).lists.get(reply.id);
		expect(list?.readFor).toBeUndefined();
		expect(list?.vault).toEqual([{ link: 'Kael', path: 'Characters/Kael.md', status: 'read' }]);
	});

	it('cites only what the chat shows of a reply without pitches', () => {
		// A block never closed (four backticks do not close it) is hidden to the end of the reply, the link after it too.
		const reply = msg('assistant', `Two so far:\n\n\`\`\`pitches\n${PITCHES.slice(0, 2).map(record).join('\n\n')}\n\`\`\`\`\n\nAsk [[Kael]].`, { brainstorm: { scriptPath: 'Script/Scene 12.md', pitches: [] } });
		expect(answerSources(turn(reply), {}, resolve).lists.get(reply.id)).toBeUndefined();
	});
});

describe('a brainstorm through core', () => {
	const CANON = 'Sequel canon.md';
	const SCENE = 'INT. BARRACKS - DAWN\n\nKAEL sharpens a blade.\n';
	const FILES = {
		'Script/Scene 12.md': SCENE,
		'Characters/Kael.md': 'Kael distrusts the Council.',
		'Characters/Mira.md': 'Mira leads the scouts.',
		'Places/Ashfall.md': 'A mining city under a volcano.',
		[CANON]: 'Kael was born in Frosthaven.',
	};
	const run = { signal: new AbortController().signal, onEvent: () => undefined };
	const open = { path: 'Script/Scene 12.md', selection: null };
	const active: ContextItem = { kind: 'active', label: 'Active note', path: 'Script/Scene 12.md', content: SCENE };

	it('pitches for the beat typed, with the notes it names, the canon note and only the read tools', async () => {
		const { core, conv, requests } = coreOver(FILES, 'Script/Scene 12.md', [read('Places/Ashfall.md'), say(block(PITCHES))]);
		const { subject, context } = await core.brainstormSubject(open, ' Mira brings the order ');
		await core.brainstorm(conv, subject, context, run);

		expect(conv.messages[0]?.content).toBe('Brainstorm directions for this beat in Scene 12: Mira brings the order');
		const [system, user] = requests[0]!.messages;
		expect(system?.content).toContain('Brainstorm (the user is writing a screenplay, [[Scene 12]] is the script');
		expect(system?.content).toContain('The sequel canon note [[Sequel canon]]');
		expect(system?.content).not.toContain('Drafting scenes');
		// The beat names Mira: her note goes, Kael's does not, though the scene names him.
		expect(user?.content).toContain('<<<note path="Characters/Mira.md">>>');
		expect(user?.content).not.toContain('<<<note path="Characters/Kael.md">>>');
		expect(user?.content).toContain(`<<<canon path="${CANON}">>>`);
		expect(user?.content).toContain(SCENE.trim());
		const tools = requests[0]!.tools?.map((t) => t.name) ?? [];
		expect(tools).toContain('read_note');
		expect(tools.filter((n) => n.startsWith('propose_') || n.startsWith('web_'))).toEqual([]);

		const reply = conv.messages.at(-1)!;
		expect(reply.brainstorm).toEqual({ scriptPath: 'Script/Scene 12.md', pitches: PITCHES });
		expect(reply.draft).toBeUndefined();
		const list = answerSources(conv.messages, conv.proposals, (link) => link).lists.get(reply.id);
		expect(list?.readFor).toBe('pitches');
		expect(list?.vault.map((v) => v.link)).toEqual(['Mira', 'Sequel canon', 'Ashfall']);
	});

	it('pitches for the selection alone, with the notes it names', async () => {
		const { core, conv, requests } = coreOver(FILES, 'Script/Scene 12.md', [say(block(PITCHES))]);
		const { subject, context } = await core.brainstormSubject({ path: 'Script/Scene 12.md', selection: 'Kael returns to Ashfall.' }, '');
		await core.brainstorm(conv, subject, context, run);
		const user = requests[0]!.messages[1]?.content ?? '';
		expect(conv.messages[0]?.content).toBe('Brainstorm directions for the selection in Scene 12.');
		expect(conv.messages[0]?.context?.selection).toBe('Kael returns to Ashfall.');
		expect(user).toContain('<<<selection from="Script/Scene 12.md">>>\nKael returns to Ashfall.');
		expect(user).toContain('<<<note path="Characters/Kael.md">>>');
		expect(user).toContain('<<<note path="Places/Ashfall.md">>>');
		expect(user).not.toContain('sharpens a blade');
	});

	it('pitches for what comes next in the open note when nothing is typed or selected', async () => {
		const { core, conv, requests } = coreOver(FILES, 'Script/Scene 12.md', [say(block(PITCHES))]);
		const { subject, context } = await core.brainstormSubject(open, '');
		await core.brainstorm(conv, subject, context, run);
		expect(conv.messages[0]?.content).toBe('Brainstorm directions for what comes next in Scene 12.');
		// With no beat, the notes are the ones the scene names.
		expect(requests[0]!.messages[1]?.content).toContain('<<<note path="Characters/Kael.md">>>');
	});

	it('takes a typed beat for a blank note, and refuses with nothing to pitch from', async () => {
		const { core, conv, requests } = coreOver({ ...FILES, 'Script/Scene 14.md': '\n' }, 'Script/Scene 14.md', [say(block(PITCHES))]);
		await expect(core.brainstormSubject({ path: null, selection: null }, 'A beat')).rejects.toThrow('Open the script note to brainstorm for');
		await expect(core.brainstormSubject({ path: 'Script/Scene 14.md', selection: null }, '  ')).rejects.toThrow('Scene 14 is empty. Type the beat');
		const { subject, context } = await core.brainstormSubject({ path: 'Script/Scene 14.md', selection: null }, 'Kael leaves');
		expect(context).toEqual([]);
		await core.brainstorm(conv, subject, context, run);
		expect(requests[0]!.messages[1]?.content).toContain('<<<note path="Characters/Kael.md">>>');
		expect(conv.messages.at(-1)?.brainstorm?.pitches).toHaveLength(4);
	});

	it.each([
		['two pitches', block(PITCHES.slice(0, 2))],
		['prose', 'Here are a few ideas: he leaves, she follows, or they fight.'],
		['a block cut short', `\`\`\`pitches\n${PITCHES.map(record).join('\n\n')}`],
		['a draft instead', '```draft\nINT. BARRACKS - DAWN\n\nKAEL\nAgain.\n```'],
		['nothing', ''],
	])('keeps a reply of %s as a plain reply with no pitches, never as a draft', async (_, reply) => {
		const { core, conv } = coreOver(FILES, 'Script/Scene 12.md', [say(reply)]);
		const { subject, context } = await core.brainstormSubject(open, '');
		await core.brainstorm(conv, subject, context, run);
		const last = conv.messages.at(-1)!;
		expect(last.content).toBe(reply);
		expect(last.brainstorm).toEqual({ scriptPath: 'Script/Scene 12.md', pitches: [] });
		expect(last.draft).toBeUndefined();
		expect(latestPitches(conv.messages)).toBeNull();
	});

	it('leaves a stopped or failed turn without a record', async () => {
		const { core, conv } = coreOver(FILES, 'Script/Scene 12.md', [read('Places/Ashfall.md')]);
		const stop = new AbortController();
		const { subject, context } = await core.brainstormSubject(open, '');
		await core.brainstorm(conv, subject, context, { signal: stop.signal, onEvent: (ev) => ev.type === 'tool_result' && stop.abort() });
		expect(conv.messages.some((m) => m.brainstorm)).toBe(false);
	});

	it('keeps the record of a reply that finished as Stop was pressed', async () => {
		const { core, conv } = coreOver(FILES, 'Script/Scene 12.md', [say(block(PITCHES))]);
		const stop = new AbortController();
		const { subject, context } = await core.brainstormSubject(open, '');
		await core.brainstorm(conv, subject, context, { signal: stop.signal, onEvent: (ev) => ev.type === 'text_delta' && stop.abort() });
		const last = conv.messages.at(-1)!;
		expect(last.interrupted).toBeUndefined();
		expect(last.brainstorm?.pitches).toEqual(PITCHES);
	});

	describe('drafting from the pitches', () => {
		const NOTE_WORDS: Pitch[] = [
			{ title: 'A change of heart', text: 'Kael decides to fix the gate and add his name to the note on the door.' },
			...PITCHES.slice(1),
		];
		const send = { ...run, context: [active], activePath: 'Script/Scene 12.md' };

		async function pitched(replies: string[], pitches = PITCHES) {
			const made = coreOver(FILES, 'Script/Scene 12.md', [say(block(pitches)), ...replies.map(say)]);
			const { subject, context } = await made.core.brainstormSubject(open, '');
			await made.core.brainstorm(made.conv, subject, context, run);
			return { ...made, cards: made.conv.messages.at(-1)! };
		}
		const names = (request: { tools?: Array<{ name: string }> } | undefined) => request?.tools?.map((t) => t.name) ?? [];

		it('sends Draft this as an ordinary draft request that carries the pitch, without the write tools', async () => {
			const { core, conv, requests, cards } = await pitched(['Kael waits [[Kael]].\n\n```draft\nINT. ARCHIVE - NIGHT\n\nKAEL\nYou signed it.\n```']);
			await core.draftPitches(conv, cards.id, [2], send);
			const request = requests[1]!;
			expect(conv.messages.at(-2)?.content).toBe(`Draft the scene for this pitch:\n\n${PITCHES[1]!.title}: ${PITCHES[1]!.text}`);
			expect(request.messages.at(-1)?.content).toContain(`${PITCHES[1]!.title}: ${PITCHES[1]!.text}`);
			expect(request.messages[0]?.content).toContain('Drafting scenes');
			expect(request.messages[0]?.content).not.toContain('```pitches');
			expect(names(request)).toContain('search_notes');
			expect(names(request).filter((n) => n.startsWith('propose_'))).toEqual([]);
			// The pitches the model wrote are still in the history it is sent.
			expect(request.messages.some((m) => m.role === 'assistant' && m.content.includes('```pitches'))).toBe(true);
			const draft = conv.messages.at(-1)!;
			expect(draft.draft?.text).toBe('INT. ARCHIVE - NIGHT\n\nKAEL\nYou signed it.');
			expect(draft.brainstorm).toBeUndefined();
		});

		it('withholds the write tools whatever the pitch says, where the same words typed would keep them', async () => {
			const { core, conv, requests, cards } = await pitched(['```draft\nA\n```', 'Done.'], NOTE_WORDS);
			await core.draftPitches(conv, cards.id, [1], send);
			expect(names(requests[1]).filter((n) => n.startsWith('propose_'))).toEqual([]);
			await core.send(conv, { ...send, text: pitchDraftRequest(NOTE_WORDS, [1])! });
			expect(names(requests[2])).toContain('propose_edit_note');
		});

		it('combines the pitches chosen into one draft request', async () => {
			const { core, conv, requests, cards } = await pitched(['```draft\nINT. GATES - DAWN\n```']);
			await core.draftPitches(conv, cards.id, [2, 4], send);
			const text = `Draft one scene that combines pitches 2 and 4:\n\n2. ${PITCHES[1]!.title}: ${PITCHES[1]!.text}\n4. ${PITCHES[3]!.title}: ${PITCHES[3]!.text}`;
			expect(conv.messages.at(-2)?.content).toBe(text);
			expect(requests[1]!.messages.at(-1)?.content.endsWith(text)).toBe(true);
			expect(conv.messages.at(-1)?.draft?.text).toBe('INT. GATES - DAWN');
		});

		it('does the same for a combine typed in the chat, against the latest pitches', async () => {
			const { core, conv, cards } = await pitched(['```draft\nINT. GATES - DAWN\n```']);
			const numbers = parseCombine('combine 2 and 4')!;
			const latest = latestPitches(conv.messages)!;
			expect(latest.messageId).toBe(cards.id);
			await core.draftPitches(conv, latest.messageId, numbers, send);
			expect(conv.messages.at(-2)?.content).toMatch(/^Draft one scene that combines pitches 2 and 4:/);
		});

		it('opens a draft of its own after an earlier draft, with no reminder of that draft', async () => {
			const { core, conv, requests, cards } = await pitched(['```draft\nFIRST SCENE\n```', '```draft\nSECOND SCENE\n```', '```draft\nSECOND SCENE, COLDER\n```']);
			await core.draftPitches(conv, cards.id, [1], send);
			await core.draftPitches(conv, cards.id, [3], send);
			const [first, second] = conv.messages.filter((m) => m.draft);
			expect(second!.draft!.thread).not.toBe(first!.draft!.thread);
			expect(requests[2]!.messages.at(-1)?.content).not.toContain('The latest draft in this chat');
			// A change asked for after it is a revision of that draft, as after any draft.
			await core.send(conv, { ...send, text: 'make Kael colder' });
			expect(requests[3]!.messages.at(-1)?.content).toContain('<<<draft>>>\nSECOND SCENE\n<<<end draft>>>');
			expect(draftVersions(conv.messages, second!.draft!.thread).map((v) => v.text)).toEqual(['SECOND SCENE', 'SECOND SCENE, COLDER']);
		});

		it('refuses pitches that are not there, and sends nothing', async () => {
			const { core, conv, requests, cards } = await pitched([]);
			const before = conv.messages.length;
			await expect(core.draftPitches(conv, cards.id, [2, 9], send)).rejects.toThrow('no longer in this conversation');
			await expect(core.draftPitches(conv, 'gone', [1], send)).rejects.toThrow('no longer in this conversation');
			expect(conv.messages).toHaveLength(before);
			expect(requests).toHaveLength(1);
		});
	});
});

describe('a brainstorm against the fake server', () => {
	interface Fake {
		baseUrl: string;
		close: () => Promise<void>;
	}
	let fake: Fake;
	beforeAll(async () => {
		fake = (await startFakeServer()) as Fake;
	});
	afterAll(() => fake.close());

	const SCENE = 'INT. BARRACKS - DAWN\n\nKAEL sharpens a blade beside MIRA.\n';
	const run = { signal: new AbortController().signal, onEvent: () => undefined };
	const open = { path: 'Script/Scene 12.md', selection: null };

	function overOllama(model = 'fake-tools') {
		const made = coreOver({ 'Script/Scene 12.md': SCENE, 'Characters/Kael.md': '# Kael\n\nDistrusts the Council.\n', 'Places/Ashfall.md': '# Ashfall\n\nAsh falls year round.\n' }, 'Script/Scene 12.md', [], undefined, model);
		const provider = new OllamaProvider(new FetchHttpClient(), () => ({ baseUrl: fake.baseUrl, model, numCtx: 16384, think: false }));
		vi.spyOn(made.core, 'provider').mockReturnValue(provider);
		return made;
	}

	it('stores the pitches streamed over the Ollama wire after the model reads a lore note', async () => {
		const { core, conv } = overOllama();
		const { subject, context } = await core.brainstormSubject(open, 'Kael learns the Council wants him gone');
		await core.brainstorm(conv, subject, context, run);
		expect(conv.messages.filter((m) => m.role === 'tool').map((m) => m.toolName)).toEqual(['read_note']);
		const record = conv.messages.at(-1)?.brainstorm;
		expect(record?.pitches.map((p) => p.title)).toEqual(['The order she never delivers', 'Ash on the ledger', 'The recruits choose', 'Back through the old gates']);
		expect(record?.pitches[1]).toEqual({ title: 'Ash on the ledger', text: 'Kael finds his name struck from the Ember Guard rolls in the Ashfall archive. He confronts Mira, who signed the page.' });
	});

	it('stores no pitches for a reply with too few', async () => {
		const { core, conv } = overOllama();
		const { subject, context } = await core.brainstormSubject(open, 'a thin beat');
		await core.brainstorm(conv, subject, context, run);
		const failed = conv.messages.at(-1)!;
		expect(failed.content).toContain('```pitches');
		expect(failed.brainstorm).toEqual({ scriptPath: 'Script/Scene 12.md', pitches: [] });
	});

	it('leaves a turn stopped while it writes its pitches as the reply it wrote, without a record', async () => {
		const whole = overOllama();
		const { subject, context } = await whole.core.brainstormSubject(open, '');
		await whole.core.brainstorm(whole.conv, subject, context, run);
		const full = whole.conv.messages.at(-1)!.content;
		const { core, conv } = overOllama('fake-slow');
		const stop = new AbortController();
		await core.brainstorm(conv, subject, context, { signal: stop.signal, onEvent: (ev) => ev.type === 'text_delta' && stop.abort() });
		const last = conv.messages.at(-1)!;
		expect(last.interrupted).toBe(true);
		expect(last.content).not.toBe('');
		expect(last.content.length).toBeLessThan(full.length);
		expect(full.startsWith(last.content)).toBe(true);
		expect(last.brainstorm).toBeUndefined();
	});

	it('drafts the scene for a pitch and for a combination from the stored cards', async () => {
		const { core, conv } = overOllama();
		const { subject, context } = await core.brainstormSubject(open, '');
		await core.brainstorm(conv, subject, context, run);
		const cards = conv.messages.at(-1)!;
		const send = { ...run, context, activePath: 'Script/Scene 12.md' };
		await core.draftPitches(conv, cards.id, [2], send);
		const one = conv.messages.at(-1)!;
		expect(one.draft?.text).toMatch(/^INT\. ASHFALL WATCHTOWER - NIGHT\n/);
		expect(one.content).toContain('"Ash on the ledger"');
		await core.draftPitches(conv, cards.id, [2, 4], send);
		expect(conv.messages.at(-1)?.content).toContain('"Ash on the ledger" and "Back through the old gates"');
	});
});
