import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../src/persistence/store';
import { deriveTitle, sanitizeConversation, StoredMessage, usageByTurn } from '../src/persistence/conversation';
import { mergeSettings, DEFAULT_SETTINGS } from '../src/settings';
import { MemoryVaultPort } from './memory-vault';

const nodeTimers = { set: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number, clear: (h: number) => clearTimeout(h) };

describe('ConversationStore', () => {
	it('creates, saves, lists and reloads conversations', async () => {
		const backend = new MemoryVaultPort();
		let t = 1;
		const store = new ConversationStore(backend, () => t++, 0, nodeTimers);
		const a = store.create();
		a.title = 'A';
		a.messages.push({ id: 'm', role: 'user', content: 'hi', createdAt: 1 });
		store.touch(a);
		await store.flush();
		expect([...backend.pluginFiles.keys()]).toEqual([`conversations/${a.id}.json`]);

		const fresh = new ConversationStore(backend, () => t++, 0, nodeTimers);
		const list = await fresh.listConversations();
		expect(list.map((e) => e.title)).toEqual(['A']);
		const loaded = await fresh.load(a.id);
		expect(loaded?.messages[0]?.content).toBe('hi');
		await fresh.delete(a.id);
		expect(backend.pluginFiles.size).toBe(0);
		expect(await fresh.listConversations()).toEqual([]);
	});

	it('does not resurrect a conversation touched after delete', async () => {
		const backend = new MemoryVaultPort();
		const store = new ConversationStore(backend, () => 1, 0, nodeTimers);
		await store.listConversations();
		const a = store.create();
		store.touch(a);
		await store.flush();
		await store.delete(a.id);
		store.touch(a);
		await store.flush();
		expect(backend.pluginFiles.size).toBe(0);
		expect(await store.listConversations()).toEqual([]);
	});

	it('ignores corrupt files', async () => {
		const backend = new MemoryVaultPort();
		backend.pluginFiles.set('conversations/bad.json', '{not json');
		backend.pluginFiles.set('conversations/wrong.json', '{"id": 5}');
		const store = new ConversationStore(backend, () => 1, 0, nodeTimers);
		expect(await store.listConversations()).toEqual([]);
	});
});

describe('conversation helpers', () => {
	it('derives titles and drops malformed stored records', () => {
		const title = deriveTitle('\n\n  Fix the   launch date please, it is wrong and should be moved to November fifteenth');
		expect(title.startsWith('Fix the launch date please,')).toBe(true);
		expect(title.endsWith('…')).toBe(true);
		expect(title.length).toBeLessThanOrEqual(60);
		expect(deriveTitle('short')).toBe('short');
		const conv = sanitizeConversation({
			id: 'c',
			messages: [{ id: 'x', role: 'user', content: 'y' }, { bogus: true }],
			proposals: {
				p1: { id: 'p1', path: 'A.md', after: 'x', kind: 'edit', status: 'pending', createdAt: 2 },
				p2: { id: 'p2', path: 'A.md', after: 'x', kind: 'edit', status: 'applied', createdAt: 1 },
				p3: { nope: true },
			},
		})!;
		expect(conv.messages).toHaveLength(1);
		expect(Object.keys(conv.proposals)).toEqual(['p1', 'p2']);
		expect(sanitizeConversation(null)).toBeNull();
	});
});

describe('usageByTurn', () => {
	it('sums every request of a user turn onto its last reply and skips turns without counts', () => {
		const msgs: StoredMessage[] = [
			{ id: 'u1', role: 'user', content: 'read it', createdAt: 1 },
			{ id: 'a1', role: 'assistant', content: '', createdAt: 2, model: 'qwen3:8b', usage: { inputTokens: 1000, outputTokens: 500, reasoningTokens: 400 }, toolCalls: [{ id: 'c', name: 'read_note', argumentsJson: '{}' }] },
			{ id: 't1', role: 'tool', content: 'note', createdAt: 3, toolCallId: 'c', toolName: 'read_note' },
			{ id: 'a2', role: 'assistant', content: 'Here it is.', createdAt: 4, model: 'qwen3:8b', usage: { inputTokens: 1600, outputTokens: 50 } },
			{ id: 'u2', role: 'user', content: 'thanks', createdAt: 5 },
			{ id: 'a3', role: 'assistant', content: '', createdAt: 6, error: 'boom' },
			{ id: 'u3', role: 'user', content: 'again', createdAt: 7 },
			{ id: 'a4', role: 'assistant', content: 'ok', createdAt: 8, model: 'other', usage: { inputTokens: 10, outputTokens: 2 } },
			{ id: 'u4', role: 'user', content: 'check', createdAt: 9 },
			// A lore check's reply carries the tokens and the count of the requests its later passes made.
			{ id: 'a5', role: 'assistant', content: '```lore\n```', createdAt: 10, model: 'other', usage: { inputTokens: 40, outputTokens: 4 }, loreCheck: { scriptPath: 's.md', issues: [], requests: 3 } },
		];
		const usage = usageByTurn(msgs);
		expect([...usage.keys()]).toEqual(['a2', 'a4', 'a5']);
		expect(usage.get('a2')).toEqual({ inputTokens: 2600, outputTokens: 550, reasoningTokens: 400, requests: 2, model: 'qwen3:8b' });
		expect(usage.get('a4')).toEqual({ inputTokens: 10, outputTokens: 2, reasoningTokens: 0, requests: 1, model: 'other' });
		expect(usage.get('a5')?.requests).toBe(4);
	});
});

describe('mergeSettings', () => {
	it('keeps defaults for unknown or mistyped values', () => {
		expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS);
		const merged = mergeSettings({ activeProvider: 'openai', ollama: { baseUrl: 'http://x:1', model: 7 }, maxToolIterations: 'lots', transport: 'requestUrl', extra: 1 });
		expect(merged.activeProvider).toBe('openai');
		expect(merged.ollama).toEqual({ baseUrl: 'http://x:1', model: '', numCtx: 16384, think: true });
		expect(merged.maxToolIterations).toBe(DEFAULT_SETTINGS.maxToolIterations);
		expect(merged.transport).toBe('requestUrl');
		expect('extra' in merged).toBe(false);
		expect(mergeSettings({ autoReadTokens: 1500 }).autoReadTokens).toBe(1500);
		expect(mergeSettings({ autoReadTokens: 'all' }).autoReadTokens).toBe(4000);
	});

	it('merges the Ollama context window and thinking switch, rejecting windows too small to work', () => {
		expect(mergeSettings({ ollama: { numCtx: 32768, think: false } }).ollama).toMatchObject({ numCtx: 32768, think: false });
		expect(mergeSettings({ ollama: { numCtx: 512 } }).ollama.numCtx).toBe(16384);
		expect(mergeSettings({ ollama: { numCtx: 4096.5, think: 'yes' } }).ollama).toMatchObject({ numCtx: 16384, think: true });
	});

	it('merges custom endpoint settings, rejecting unknown auth kinds', () => {
		expect(mergeSettings({ activeProvider: 'openai' }).custom).toEqual(DEFAULT_SETTINGS.custom);
		const merged = mergeSettings({
			activeProvider: 'custom',
			custom: { baseUrl: 'http://127.0.0.1:1234/v1', model: 'm', apiKeySecretId: 'cu', auth: 'none', authHeader: 'api-key', streaming: false, toolCalling: false },
		});
		expect(merged.activeProvider).toBe('custom');
		expect(merged.custom).toEqual({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'm', apiKeySecretId: 'cu', auth: 'none', authHeader: 'api-key', streaming: false, toolCalling: false });
		expect(mergeSettings({ custom: { auth: 'basic', streaming: 'no' } }).custom).toEqual(DEFAULT_SETTINGS.custom);
	});

	it('merges Anthropic and Gemini settings and keeps settings saved before they existed', () => {
		const legacy = mergeSettings({ activeProvider: 'openai', openai: { apiKeySecretId: 'oa', model: 'gpt-x' } });
		expect(legacy.anthropic).toEqual(DEFAULT_SETTINGS.anthropic);
		expect(legacy.gemini).toEqual(DEFAULT_SETTINGS.gemini);
		expect(legacy.openai.apiKeySecretId).toBe('oa');

		const merged = mergeSettings({
			activeProvider: 'gemini',
			anthropic: { apiKeySecretId: 'ant', model: 'claude-x', maxTokens: 2048 },
			gemini: { apiKeySecretId: 'gem', model: 'gemini-x', baseUrl: 'http://g' },
		});
		expect(merged.activeProvider).toBe('gemini');
		expect(merged.anthropic).toEqual({ ...DEFAULT_SETTINGS.anthropic, apiKeySecretId: 'ant', model: 'claude-x', maxTokens: 2048 });
		expect(merged.gemini).toEqual({ apiKeySecretId: 'gem', model: 'gemini-x', baseUrl: 'http://g' });
		expect(mergeSettings({ activeProvider: 'mistral', anthropic: { maxTokens: -5 } })).toMatchObject({
			activeProvider: DEFAULT_SETTINGS.activeProvider,
			anthropic: { maxTokens: DEFAULT_SETTINGS.anthropic.maxTokens },
		});
	});
});
