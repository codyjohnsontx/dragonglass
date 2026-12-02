import { TFile } from 'obsidian';
import type { App, Plugin } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { ContextChoice, readContext } from '../src/agent/context';
import { RunEvent } from '../src/agent/runtime';
import { DragonglassCore } from '../src/core';
import { Conversation, newConversation } from '../src/persistence/conversation';
import type { ChatRequest, Provider } from '../src/providers/types';
import { mergeSettings } from '../src/settings';
import { chosenSelection, selectionAlreadySent, SentSelection, sentSelectionAfter } from '../src/ui/sent-selection';

const NOTE = 'Welcome.md';
const SELECTION = 'This is a disp';

function setup(model: string) {
	const file = (path: string) => Object.assign(new TFile(), { path, basename: path.replace(/\.md$/, ''), extension: 'md', stat: { size: 0, mtime: 0 } });
	const noEvent = () => ({});
	const app = {
		vault: {
			configDir: '.obsidian',
			getMarkdownFiles: () => [file(NOTE)],
			getRoot: () => ({ path: '', children: [] }),
			getFileByPath: (path: string) => (path === NOTE ? file(path) : null),
			getAbstractFileByPath: (path: string) => (path === NOTE ? file(path) : null),
			cachedRead: () => Promise.resolve(`# Welcome\n\n${SELECTION}osable test vault.\n`),
			on: noEvent,
		},
		metadataCache: { on: noEvent, getFileCache: () => null, resolvedLinks: {}, unresolvedLinks: {} },
		workspace: { on: noEvent, onLayoutReady: () => undefined, getActiveViewOfType: () => null, getActiveFile: () => file(NOTE) },
		secretStorage: { getSecret: () => null },
	} as unknown as App;
	const plugin = { registerEvent: () => undefined } as unknown as Plugin;
	const core = new DragonglassCore(app, plugin, mergeSettings({ ollama: { model } }), () => Promise.resolve());
	const requests: ChatRequest[] = [];
	const provider = {
		id: 'ollama',
		capabilities: { toolCalling: true },
		contextWindow: () => Promise.resolve(8192),
		async *chat(request: ChatRequest) {
			requests.push(request);
			await Promise.resolve();
			yield* [{ type: 'text', delta: 'Hello.' }, { type: 'done', finishReason: 'stop' }];
		},
	} as unknown as Provider;
	vi.spyOn(core, 'provider').mockReturnValue(provider);
	return { core, requests, conv: newConversation('c', 0) };
}

const choice: ContextChoice = { active: { path: NOTE, selection: SELECTION }, includeActive: true, includeSelection: true, attachments: [] };

/** The chat view's submit: mark the selection sent at the click, then settle it once the send ran. */
async function submit(core: DragonglassCore, conv: Conversation, prior: SentSelection | null): Promise<{ sent: SentSelection | null; events: RunEvent[] }> {
	const events: RunEvent[] = [];
	const before = conv.messages.length;
	await core.send(conv, {
		text: 'hello there',
		context: await readContext(core.vault, choice),
		activePath: choice.active.path,
		signal: new AbortController().signal,
		onEvent: (ev) => events.push(ev),
	});
	return { sent: sentSelectionAfter(prior, choice, conv.messages.slice(before)), events };
}

describe('the selection a send carries', () => {
	it('stays unsent when the send is refused for want of a model, so the retry includes it', async () => {
		const { core, conv, requests } = setup('');
		const refused = await submit(core, conv, null);
		expect(refused.events).toContainEqual(expect.objectContaining({ type: 'error', error: expect.objectContaining({ message: expect.stringMatching(/No model selected/) }) }));
		expect(conv.messages).toEqual([]);
		expect(selectionAlreadySent(refused.sent, choice.active)).toBe(false);

		await core.setActiveModel('fake-tools');
		const retry = await submit(core, conv, refused.sent);
		expect(conv.messages[0]?.context?.selection).toBe(SELECTION);
		expect(requests[0]?.messages.at(-1)?.content).toContain(SELECTION);
		expect(selectionAlreadySent(retry.sent, choice.active)).toBe(true);
	});

	it('is marked sent once a send puts it in the conversation, and stays so after a send without it', () => {
		const sent = chosenSelection(choice);
		expect(sent).toEqual({ path: NOTE, text: SELECTION });
		expect(selectionAlreadySent(sent, choice.active)).toBe(true);
		expect(selectionAlreadySent(sent, { path: NOTE, selection: 'other text' })).toBe(false);
		expect(selectionAlreadySent(sent, { path: 'Other.md', selection: SELECTION })).toBe(false);
		const without = { ...choice, includeSelection: false };
		expect(chosenSelection(without)).toBeNull();
		expect(sentSelectionAfter(sent, without, [{ id: 'u', role: 'user', content: 'hi', createdAt: 0 }])).toBe(sent);
	});
});
