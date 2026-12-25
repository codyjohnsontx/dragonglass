import { TFile } from 'obsidian';
import type { App, Plugin } from 'obsidian';
import { vi } from 'vitest';
import { DragonglassCore } from '../src/core';
import { newConversation } from '../src/persistence/conversation';
import type { ChatRequest, Provider, StreamEvent } from '../src/providers/types';
import { mergeSettings } from '../src/settings';

/**
 * `DragonglassCore` itself, outside Obsidian, for tests of a send end to end:
 * a core over `files` with `open` as the open note and `Script` as the script
 * folder and `model` as the Ollama model, whose provider plays `replies` in
 * order and records each request.
 * `switchTo` opens another note.
 */
export function coreOver(files: Record<string, string>, open: string, replies: StreamEvent[][], contextWindow?: number, model = 'm') {
	const file = (path: string) => Object.assign(new TFile(), { path, basename: path.replace(/^.*\//, '').replace(/\.md$/, ''), extension: 'md', stat: { size: files[path]?.length ?? 0, mtime: 0 } });
	const noEvent = () => ({});
	const app = {
		vault: {
			configDir: '.obsidian',
			getMarkdownFiles: () => Object.keys(files).map(file),
			getRoot: () => ({ path: '', children: [] }),
			getFileByPath: (path: string) => (path in files ? file(path) : null),
			getAbstractFileByPath: (path: string) => (path in files ? file(path) : null),
			cachedRead: (f: TFile) => Promise.resolve(files[f.path]),
			on: noEvent,
		},
		metadataCache: { on: noEvent, getFileCache: () => null, resolvedLinks: {}, unresolvedLinks: {} },
		workspace: { on: noEvent, onLayoutReady: () => undefined, getActiveViewOfType: () => null, getActiveFile: () => file(open) },
		secretStorage: { getSecret: () => null },
	} as unknown as App;
	const plugin = { registerEvent: () => undefined } as unknown as Plugin;
	const settings = mergeSettings({ scriptFolder: 'Script', ollama: { model } });
	const core = new DragonglassCore(app, plugin, settings, () => Promise.resolve());
	const requests: ChatRequest[] = [];
	const provider = {
		id: 'ollama',
		capabilities: { toolCalling: true },
		contextWindow: () => Promise.resolve(contextWindow),
		async *chat(request: ChatRequest) {
			requests.push(request);
			await Promise.resolve();
			yield* replies.shift() ?? [];
		},
	} as unknown as Provider;
	vi.spyOn(core, 'provider').mockReturnValue(provider);
	const switchTo = (path: string) => {
		open = path;
	};
	return { core, requests, conv: newConversation('c', 0), switchTo };
}

/** A model turn that answers with `text`. */
export const say = (text: string): StreamEvent[] => [{ type: 'text', delta: text }, { type: 'done', finishReason: 'stop' }];

/** A model turn that calls read_note on `path`. */
export const read = (path: string): StreamEvent[] => [{ type: 'tool_call', call: { id: 'r', name: 'read_note', argumentsJson: JSON.stringify({ path }) } }, { type: 'done', finishReason: 'tool_calls' }];
