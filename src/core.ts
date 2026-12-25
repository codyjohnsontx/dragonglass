import { App, Plugin } from 'obsidian';
import { autoReadBudget, buildSystemPrompt, ContextItem, fitLoreNotes, formatContextBlock, noteTokenBudget, shownChars, toProviderMessages, userMessage, vaultMap } from './agent/context';
import { RunEvent, runAgent, RunOptions } from './agent/runtime';
import { ToolRegistry } from './agent/tools';
import { Conversation, deriveTitle, StoredMessage } from './persistence/conversation';
import { ConversationStore } from './persistence/store';
import { FetchHttpClient, HttpClient } from './providers/http';
import { createRequestUrlClient } from './providers/obsidian-http';
import { loadModelChoices, ModelChoices } from './providers/model-choices';
import { createProviders, modelFor, setModelFor } from './providers/registry';
import { ConnectionStatus, Provider, ProviderError, ProviderId, Usage } from './providers/types';
import { DragonglassSettings } from './settings';
import { VaultSearchIndex } from './search/vault-index';
import { createVaultTools } from './tools/vault-tools';
import { createWebTools, DEFAULT_MAX_PAGE_CHARS, nextWebNumber, WebSearchApprover } from './tools/web-tools';
import { researchNoteFor } from './web/research-note';
import { parsePreferredSites, TavilySearch } from './web/search';
import { brainstormRequest, BrainstormSubject, parsePitches, pitchDraftRequest } from './agent/brainstorm';
import { asksForDraft, draftingForSend, followsDraft, parseDraft, proposeDraftInsert, revisionReminder, threadForDraft } from './agent/drafting';
import { canonContext, canonNotePath, groundLoreCheck, isLoreNote, loreForScript, LoreCheckRecord, LoreIssue, loreCheckRequest, parseLoreBlock, proposeCanonEntry, proposeLoreFix, RawIssue, runSecondPasses, shownPaths, sumUsage } from './agent/lore-check';
import { ObsidianVaultPort } from './vault/obsidian-port';
import type { ActiveContext } from './vault/port';
import { baseName, normalizeVaultPath } from './vault/paths';
import { ChangeProposal, ProposalEngine, ProposalError } from './vault/proposals';

/**
 * Wires providers, tools, persistence and the agent loop together. The chat
 * view talks to this class; nothing here touches the DOM.
 */

export interface SendOptions {
	text: string;
	context: ContextItem[];
	/** The note that was open at the click, which the drafting rules treat as the script. */
	activePath: string | null;
	signal: AbortSignal;
	onEvent: (ev: RunEvent) => void;
	/** Asks the user to approve a web search. Without it, or without a Tavily key, the model has no web tools. */
	approveWebSearch?: WebSearchApprover;
	/** This send is a lore check of the first context item. */
	loreCheck?: { scriptPath: string; resolve: (link: string) => string | null };
	/** This send is a brainstorm: of the first context item, or of the typed beat alone when the note is blank. */
	brainstorm?: BrainstormSubject;
	/**
	 * This send asks for a scene from pitches (Draft this, Combine): a draft
	 * request by construction, so it goes without the write tools whatever
	 * its words, carries no reminder of an earlier draft, and its draft opens
	 * a thread of its own.
	 */
	pitchDraft?: true;
}

/** What the chat view supplies for a send it does not word itself. */
export type TurnOptions = Pick<SendOptions, 'signal' | 'onEvent'>;

export interface LoreCheckOptions {
	signal: AbortSignal;
	onEvent: (ev: RunEvent) => void;
	/** Resolves a cited note's name to its path, as Obsidian would. */
	resolve: (link: string) => string | null;
}

export class DragonglassCore {
	readonly vault: ObsidianVaultPort;
	readonly store: ConversationStore;
	readonly proposals: ProposalEngine;
	readonly searchIndex: VaultSearchIndex;
	private readonly providers;
	private readonly fetchClient = new FetchHttpClient();
	private readonly requestUrlClient: HttpClient;
	private readonly webSearch: TavilySearch;
	private readonly getSecret: (id: string) => string | null;
	private settings: DragonglassSettings;
	private readonly saveSettings: () => Promise<void>;

	constructor(app: App, plugin: Plugin, settings: DragonglassSettings, saveSettings: () => Promise<void>) {
		this.settings = settings;
		this.saveSettings = saveSettings;
		this.vault = new ObsidianVaultPort(app, plugin);
		this.store = new ConversationStore(this.vault);
		this.proposals = new ProposalEngine(this.vault);
		this.searchIndex = new VaultSearchIndex(this.vault);
		// After layout ready: Obsidian reports every file as created while it loads the vault.
		app.workspace.onLayoutReady(() => void this.searchIndex.start());
		this.requestUrlClient = createRequestUrlClient();
		this.getSecret = (id) => app.secretStorage.getSecret(id);
		// Search and page reads go through requestUrl whatever the chat transport: no CORS, and the same for every provider.
		this.webSearch = new TavilySearch(this.requestUrlClient, () => ({ baseUrl: this.settings.webSearch.baseUrl, apiKey: () => this.webSearchKey() }));
		this.providers = createProviders(
			() => (this.settings.transport === 'requestUrl' ? this.requestUrlClient : this.fetchClient),
			() => this.settings,
			{ getSecret: (id) => app.secretStorage.getSecret(id) },
		);
	}

	dispose(): void {
		this.searchIndex.dispose();
	}

	updateSettings(settings: DragonglassSettings): void {
		this.settings = settings;
	}

	getSettings(): DragonglassSettings {
		return this.settings;
	}

	provider(id: ProviderId = this.settings.activeProvider): Provider {
		return this.providers[id];
	}

	activeModel(): string {
		return modelFor(this.settings, this.settings.activeProvider);
	}

	async setActiveProvider(id: ProviderId): Promise<void> {
		this.settings.activeProvider = id;
		await this.saveSettings();
	}

	async setActiveModel(model: string): Promise<void> {
		setModelFor(this.settings, this.settings.activeProvider, model);
		await this.saveSettings();
	}

	checkConnection(id: ProviderId = this.settings.activeProvider, signal?: AbortSignal): Promise<ConnectionStatus> {
		return this.provider(id).checkConnection(signal);
	}

	/** Models to offer for `id`: its own list when it answers, else its built-in suggestions. */
	modelChoices(id: ProviderId = this.settings.activeProvider, signal?: AbortSignal): Promise<ModelChoices> {
		return loadModelChoices(this.provider(id), signal);
	}

	/** The Tavily key from SecretStorage, or null when none is set. */
	private webSearchKey(): string | null {
		const id = this.settings.webSearch.apiKeySecretId;
		const key = id ? this.getSecret(id) : null;
		return key?.trim() ? key : null;
	}

	/** True when the active provider sends data off the machine. */
	activeProviderIsRemote(): boolean {
		return this.provider().capabilities.remote;
	}

	/** The model's context window when the provider reports it; note budgets in agent/context derive from it. */
	private async contextWindow(provider: Provider, model: string, signal?: AbortSignal): Promise<number | undefined> {
		if (!provider.contextWindow) return undefined;
		try {
			return await provider.contextWindow(model, signal);
		} catch {
			return undefined;
		}
	}

	/**
	 * The vault tools for one send. Each send gets its own registry so the
	 * note budgets the read tools apply are the ones computed for that send's
	 * provider and model, even when two sends overlap.
	 */
	private createTools(contextWindow: number | undefined, web: { approve: WebSearchApprover; firstNumber: number } | null, readOnly: boolean): ToolRegistry {
		const tools = new ToolRegistry();
		const maxReadTokens = noteTokenBudget(contextWindow);
		const options = () => ({
			maxReadChars: this.settings.maxCharsPerNote,
			maxReadTokens,
			maxSearchResults: 20,
			autoReadTokens: autoReadBudget(this.settings.autoReadTokens, contextWindow),
			excludeFolder: this.scriptFolder(),
		});
		for (const t of createVaultTools(this.vault, this.proposals, options, this.searchIndex)) if (t.readOnly || !readOnly) tools.register(t);
		if (web) {
			const webTools = createWebTools({
				search: this.webSearch,
				http: this.requestUrlClient,
				approve: web.approve,
				preferredSites: () => parsePreferredSites(this.settings.webSearch.preferredSites),
				maxPageChars: Math.min(DEFAULT_MAX_PAGE_CHARS, this.settings.maxCharsPerNote),
				// Three pages share the room one note read gets.
				maxPageTokens: maxReadTokens === undefined ? undefined : Math.floor(maxReadTokens / 3),
				firstNumber: web.firstNumber,
			});
			for (const t of webTools) tools.register(t);
		}
		return tools;
	}

	/**
	 * Send a user message in `conv`, stream the reply, and persist every
	 * message as it is produced. Resolves when the turn is over.
	 */
	async send(conv: Conversation, opts: SendOptions): Promise<void> {
		const provider = this.provider();
		const model = this.activeModel();
		if (!model) {
			opts.onEvent({ type: 'error', error: new ProviderError('invalid_request', 'No model selected. Pick one in settings or the model menu.') });
			return;
		}
		const lore = opts.loreCheck;
		const storm = opts.brainstorm;
		const contextWindow = await this.contextWindow(provider, model, opts.signal);
		const noteTokens = noteTokenBudget(contextWindow);
		const canon = await canonContext(this.vault, this.canonNote());
		// The notes a check's script names, or a brainstorm's beat: the typed beat and the selection, else the open note.
		const naming = lore ? opts.context[0]?.content : storm ? [storm.beat, storm.selection].filter(Boolean).join('\n') || opts.context[0]?.content : undefined;
		const scriptPath = lore?.scriptPath ?? storm?.path;
		const { items: loreNotes, named } = scriptPath !== undefined ? await loreForScript(this.vault, naming?.slice(0, this.settings.maxCharsPerNote) ?? '', { scriptPath, scriptFolder: this.scriptFolder(), canonPath: this.canonNote() }) : { items: [], named: 0 };
		const context = fitLoreNotes([...opts.context, ...loreNotes, ...(canon ? [canon] : [])], this.settings.maxCharsPerNote, noteTokens);
		const userMsg = userMessage(newId(), opts.text, context, Date.now());
		if (conv.messages.length === 0) conv.title = deriveTitle(opts.text);
		conv.messages.push(userMsg);
		this.store.touch(conv);

		const contextBlock = [formatContextBlock(context, this.settings.maxCharsPerNote, noteTokens), lore || storm || opts.pitchDraft ? '' : revisionReminder(conv.messages)].filter(Boolean).join('\n\n');
		const messages = toProviderMessages(conv.messages, contextBlock);
		const map = vaultMap(this.vault, userMsg.context?.activeNotePath ?? null, this.scriptFolder());
		const drafting = await draftingForSend(this.vault, opts.activePath, opts.context, this.scriptFolder());
		const webReady = this.webSearchKey() !== null && opts.approveWebSearch !== undefined;
		const webSearch = webReady ? 'available' : 'needs-key';
		const pastSources = conv.messages.map((m) => m.sources);
		const webSources = conv.messages.some((m) => m.sources?.some((src) => src.kind === 'web'));

		let current: StoredMessage | null = null;
		const run: Omit<RunOptions, 'onMessages'> = {
			provider,
			model,
			system: (toolsEnabled) => buildSystemPrompt({ toolsEnabled, maxCharsPerNote: this.settings.maxCharsPerNote, vault: map, webSearch, webSources, drafting, loreCheck: lore?.scriptPath, brainstorm: storm?.path, canon: canon ? canon.label : undefined }),
			messages,
			tools: this.createTools(
				contextWindow,
				!lore && !storm && webReady && opts.approveWebSearch ? { approve: opts.approveWebSearch, firstNumber: nextWebNumber(pastSources) } : null,
				lore !== undefined || storm !== undefined || opts.pitchDraft === true || followsDraft(conv.messages, opts.activePath) || asksForDraft(opts.text, drafting, this.scriptFolder()),
			),
			toolsEnabled: this.settings.toolsEnabled,
			conversationId: conv.id,
			signal: opts.signal,
			maxIterations: this.settings.maxToolIterations,
		};
		const events = runAgent(run);
		for await (const ev of events) {
			switch (ev.type) {
				case 'assistant_start':
					current = { id: newId(), role: 'assistant', content: '', createdAt: Date.now(), provider: provider.id, model };
					conv.messages.push(current);
					break;
				case 'text_delta':
					if (current) current.content += ev.delta;
					break;
				case 'thinking_delta':
					if (current) current.thinking = (current.thinking ?? '') + ev.delta;
					break;
				case 'assistant_end':
					if (current) {
						current.content = ev.content;
						current.thinking = ev.thinking || undefined;
						current.toolCalls = ev.toolCalls.length ? ev.toolCalls : undefined;
						current.usage = ev.usage;
						current.warnings = ev.warnings.length ? ev.warnings : undefined;
						// A brainstorm was told not to draft: a draft block in its reply is not a draft, and the reply is one that gave no pitches.
						const draft = storm ? null : parseDraft(ev.content);
						if (draft) current.draft = { thread: threadForDraft(conv.messages, draft.fresh || opts.pitchDraft === true, newId), text: draft.text };
						if (storm && ev.toolCalls.length === 0 && !opts.signal.aborted) current.brainstorm = { scriptPath: storm.path, ...(storm.beat ? { beat: storm.beat } : {}), pitches: parsePitches(ev.content) ?? [] };
						const issues = lore && ev.toolCalls.length === 0 ? parseLoreBlock(ev.content) : null;
						if (lore && issues) {
							current.loreCheck = this.loreResult(conv, userMsg.id, lore, context, canon, named, issues, noteTokens);
							if (opts.signal.aborted) current.loreCheck.passesStopped = true;
							else await this.lorePasses(conv, current, current.loreCheck, issues, lore, context, canon, userMsg.id, noteTokens, run, opts);
						}
					}
					this.store.touch(conv);
					break;
				case 'tools_disabled':
					if (current) conv.messages.splice(conv.messages.indexOf(current), 1);
					current = null;
					break;
				case 'tool_result': {
					const toolMsg: StoredMessage = {
						id: newId(),
						role: 'tool',
						content: ev.result.content,
						createdAt: Date.now(),
						toolCallId: ev.call.id,
						toolName: ev.call.name,
						isError: ev.result.isError,
					};
					if (ev.result.sources?.length) toolMsg.sources = ev.result.sources;
					if (ev.result.proposal) {
						conv.proposals[ev.result.proposal.id] = ev.result.proposal;
						toolMsg.proposalId = ev.result.proposal.id;
					}
					conv.messages.push(toolMsg);
					this.store.touch(conv);
					break;
				}
				case 'error':
					if (current) {
						if (ev.error.kind === 'cancelled') current.interrupted = true;
						else current.error = ev.error.userMessage();
					} else {
						conv.messages.push({
							id: newId(),
							role: 'assistant',
							content: '',
							createdAt: Date.now(),
							provider: provider.id,
							model,
							error: ev.error.userMessage(),
						});
					}
					this.store.touch(conv);
					break;
				default:
					break;
			}
			opts.onEvent(ev);
		}
		if (lore && !opts.signal.aborted && current && !current.error && !current.loreCheck) {
			(current.warnings ??= []).push('The model did not answer with a list of issues, so there is nothing to fix from here. Run the check again.');
		}
		this.store.touch(conv);
	}

	/** What a lore check's records are grounded against: the script text shown to the model, and a grounding over the paths a check saw. */
	private loreGround(lore: NonNullable<SendOptions['loreCheck']>, context: ContextItem[], canon: ContextItem | null, noteTokens: number | undefined) {
		const [script] = context;
		const sent = shownChars(context, this.settings.maxCharsPerNote, noteTokens);
		const chars = sent[0] ?? 0;
		const notes = { scriptPath: lore.scriptPath, scriptFolder: this.scriptFolder() };
		const scope = (script?.content ?? '').slice(0, chars);
		const ground = (raw: readonly RawIssue[], shown: ReadonlySet<string>) => groundLoreCheck(raw, { ...notes, scope, canonText: canon?.content ?? null, resolve: lore.resolve, shown, newId });
		return { scope, chars, sent, notes, ground };
	}

	/** Check a lore check reply against the script and what the turn showed the model. */
	private loreResult(conv: Conversation, userId: string, lore: NonNullable<SendOptions['loreCheck']>, context: ContextItem[], canon: ContextItem | null, named: number, raw: RawIssue[], noteTokens: number | undefined): LoreCheckRecord {
		const [script] = context;
		const shown = shownPaths(conv.messages, userId);
		const { chars, sent, notes, ground } = this.loreGround(lore, context, canon, noteTokens);
		const total = script?.content.length ?? 0;
		const canonChars = canon ? (sent[context.indexOf(canon)] ?? 0) : 0;
		const loreCut = named - context.filter((item, i) => item.kind === 'lore' && sent[i] === item.content.length).length;
		const grounded = ground(raw, shown);
		const readLore = grounded.issues.length > 0 || [...shown].some((p) => p !== this.canonNote() && isLoreNote(p, notes));
		return {
			scriptPath: lore.scriptPath,
			...grounded,
			...(readLore ? {} : { readNoLore: true as const }),
			...(chars < total ? { shown: { chars, of: total } } : {}),
			...(canon && canonChars < canon.content.length ? { canonShown: { chars: canonChars, of: canon.content.length } } : {}),
			...(loreCut > 0 ? { loreCut } : {}),
		};
	}

	/**
	 * The passes after a lore check's first turn (`runSecondPasses`): a second
	 * check merged in, every flag read again against its note, then the canon
	 * pass. They run before the reply's `assistant_end` reaches the view, so
	 * the card shows the final list, and the view hears a status line and the
	 * reasoning meanwhile. Their reasoning, tokens and the notes the hunt read
	 * land on the reply; nothing of them joins the conversation the model
	 * sees next time.
	 */
	private async lorePasses(conv: Conversation, message: StoredMessage, check: LoreCheckRecord, firstRaw: RawIssue[], lore: NonNullable<SendOptions['loreCheck']>, context: ContextItem[], canon: ContextItem | null, userId: string, noteTokens: number | undefined, run: Omit<RunOptions, 'onMessages'>, opts: SendOptions): Promise<void> {
		const { scope, notes, ground } = this.loreGround(lore, context, canon, noteTokens);
		const outcome = await runSecondPasses(check, {
			provider: run.provider,
			model: run.model,
			hunt: () => runAgent(run),
			firstRaw,
			ground,
			contextPaths: new Set(context.flatMap((item) => (item.path ? [item.path] : []))),
			readNote: (path) => this.vault.readNote(path),
			scope,
			scriptPath: lore.scriptPath,
			canon,
			maxCharsPerNote: this.settings.maxCharsPerNote,
			noteTokens,
			signal: opts.signal,
			onEvent: opts.onEvent,
		});
		const { huntSources, thinking, usage, ...record } = outcome;
		delete check.leftOut;
		Object.assign(check, record);
		if (huntSources.length > 0) message.sources = huntSources;
		// The reply's sources are the hunt's reads, so the turn's shown paths now cover both checks.
		const seen = shownPaths(conv.messages, userId);
		if (check.issues.length > 0 || [...seen].some((p) => p !== this.canonNote() && isLoreNote(p, notes))) delete check.readNoLore;
		else check.readNoLore = true;
		if (thinking) message.thinking = [message.thinking, thinking].filter(Boolean).join('\n\n');
		if (usage) message.usage = sumUsage(message.usage, usage);
		if (opts.signal.aborted) message.interrupted = true;
	}

	/**
	 * Save to vault: propose a research note for an answer that cites web
	 * pages. It goes through the ProposalEngine like any new note and is
	 * reviewed under the answer; nothing is written until the user approves.
	 * Returns null when the answer cites no web page a search returned.
	 */
	async proposeResearchNote(conv: Conversation, messageId: string, resolve: (link: string) => string | null): Promise<ChangeProposal | null> {
		const note = researchNoteFor(conv.messages, conv.proposals, messageId, resolve, (path) => this.vault.exists(path), new Date());
		const message = conv.messages.find((m) => m.id === messageId);
		if (!note || !message) return null;
		const proposal = await this.proposals.proposeCreate(conv.id, note.path, note.content, 'Research note from a web-sourced answer');
		conv.proposals[proposal.id] = proposal;
		message.researchProposalId = proposal.id;
		this.store.touch(conv);
		return proposal;
	}

	/** The script folder setting as a vault path; empty when unset. */
	scriptFolder(): string {
		return normalizeVaultPath(this.settings.scriptFolder);
	}

	/** The sequel canon note's vault path. */
	canonNote(): string {
		return canonNotePath(this.settings.canonNote, this.vault.configDir);
	}

	/**
	 * What a lore check covers: the open note, or its selection when there is
	 * one. Refuses, with a reason for the user, when there is nothing to check.
	 * `active` is what was open at the click, which the chat view takes before
	 * its connection check; another note may be open by the time this runs.
	 */
	async loreScript(active: ActiveContext = this.vault.getActiveContext()): Promise<ContextItem> {
		const { path, selection } = active;
		if (!path) throw new ProposalError('Open the script note to check, then try again.');
		if (path === this.canonNote()) throw new ProposalError(`${baseName(path)} is the sequel canon note, so there is nothing to check it against.`);
		const content = selection || (await this.vault.readNote(path));
		if (!content?.trim()) throw new ProposalError(`${baseName(path)} is empty, so there is nothing to check.`);
		return selection ? { kind: 'selection', label: 'Selection', path, content } : { kind: 'active', label: 'Active note', path, content };
	}

	/** Lore check: a read-only turn on `script`; the result lands on the reply as a `LoreCheckRecord`. */
	async checkLore(conv: Conversation, script: ContextItem, opts: LoreCheckOptions): Promise<void> {
		const path = script.path ?? '';
		await this.send(conv, { text: loreCheckRequest(path, script.kind === 'selection'), context: [script], activePath: script.path, signal: opts.signal, onEvent: opts.onEvent, loreCheck: { scriptPath: path, resolve: opts.resolve } });
	}

	/**
	 * What a brainstorm goes on: the open note's selection when there is one,
	 * else the note. A blank note is enough with a typed beat. Refuses, with a
	 * reason for the user, when there is nothing to pitch from. `active` is
	 * what was open at the click, as for `loreScript`.
	 */
	async brainstormSubject(active: ActiveContext, typed: string): Promise<{ subject: BrainstormSubject; context: ContextItem[] }> {
		const { path, selection } = active;
		if (!path) throw new ProposalError('Open the script note to brainstorm for, then try again.');
		const subject: BrainstormSubject = { path, selection: selection?.trim() ? selection : null, beat: typed.trim() || null };
		if (subject.selection) return { subject, context: [{ kind: 'selection', label: 'Selection', path, content: subject.selection }] };
		const content = await this.vault.readNote(path);
		if (content?.trim()) return { subject, context: [{ kind: 'active', label: 'Active note', path, content }] };
		if (!subject.beat) throw new ProposalError(`${baseName(path)} is empty. Type the beat to brainstorm in the message box, then try again.`);
		return { subject, context: [] };
	}

	/** Brainstorm: a read-only turn on `subject`; the pitches land on the reply as a `BrainstormRecord`. */
	async brainstorm(conv: Conversation, subject: BrainstormSubject, context: ContextItem[], opts: TurnOptions): Promise<void> {
		await this.send(conv, { ...opts, text: brainstormRequest(subject), context, activePath: subject.path, brainstorm: subject });
	}

	/** Retry: ask again what the brainstorm that ended in reply `messageId` asked, reading the note as it is now. */
	async retryBrainstorm(conv: Conversation, messageId: string, opts: TurnOptions): Promise<void> {
		const at = conv.messages.findIndex((m) => m.id === messageId);
		const record = conv.messages[at]?.brainstorm;
		if (!record) throw new ProposalError('That brainstorm is no longer in this conversation.');
		// The selection it was asked about is on the turn's user message, where the chat shows it.
		const asked = conv.messages.slice(0, at).reverse().find((m) => m.role === 'user');
		const { subject, context } = await this.brainstormSubject({ path: record.scriptPath, selection: asked?.context?.selection ?? null }, record.beat ?? '');
		await this.brainstorm(conv, subject, context, opts);
	}

	/**
	 * Draft this and Combine: an ordinary draft send whose words are the
	 * pitches chosen from the brainstorm reply `messageId`, by their numbers on
	 * the cards. `opts` is the send the composer would make, without its text.
	 */
	async draftPitches(conv: Conversation, messageId: string, numbers: readonly number[], opts: Omit<SendOptions, 'text' | 'loreCheck' | 'brainstorm' | 'pitchDraft'>): Promise<void> {
		const pitches = conv.messages.find((m) => m.id === messageId)?.brainstorm?.pitches ?? [];
		const text = pitchDraftRequest(pitches, numbers);
		if (text === null) throw new ProposalError('Those pitches are no longer in this conversation.');
		await this.send(conv, { ...opts, text, pitchDraft: true });
	}

	/** The issue and its check, or an error for a list that is gone. */
	private loreIssue(conv: Conversation, messageId: string, issueId: string): { check: LoreCheckRecord; issue: LoreIssue } {
		const check = conv.messages.find((m) => m.id === messageId)?.loreCheck;
		const issue = check?.issues.find((i) => i.id === issueId);
		if (!check || !issue) throw new ProposalError('That issue is no longer in this conversation.');
		return { check, issue };
	}

	/** Fix it: propose the corrected line in the script, reviewed under the issue. */
	async fixLoreIssue(conv: Conversation, messageId: string, issueId: string): Promise<ChangeProposal> {
		const { check, issue } = this.loreIssue(conv, messageId, issueId);
		return this.holdIssueProposal(conv, issue, await proposeLoreFix(this.proposals, this.vault, conv.id, check.scriptPath, issue));
	}

	/** Intentional: propose recording the change in the sequel canon note, reviewed under the issue. */
	async markLoreIntentional(conv: Conversation, messageId: string, issueId: string): Promise<ChangeProposal> {
		const { check, issue } = this.loreIssue(conv, messageId, issueId);
		return this.holdIssueProposal(conv, issue, await proposeCanonEntry(this.proposals, this.vault, conv.id, this.canonNote(), check.scriptPath, issue));
	}

	private holdIssueProposal(conv: Conversation, issue: LoreIssue, proposal: ChangeProposal): ChangeProposal {
		conv.proposals[proposal.id] = proposal;
		issue.proposalId = proposal.id;
		this.store.touch(conv);
		return proposal;
	}

	/**
	 * Insert a draft version into the open note: a proposal that puts the
	 * draft over the editor's selection or at its cursor, reviewed under the
	 * draft like any edit. An earlier insert of the same thread still awaiting
	 * review is superseded (rejected), so one review is open per draft.
	 * `resolve` finds the note a [[link]] in the draft names, as Obsidian would.
	 */
	async insertDraft(conv: Conversation, messageId: string, resolve: (link: string) => string | null): Promise<ChangeProposal> {
		const message = conv.messages.find((m) => m.id === messageId);
		if (!message?.draft) throw new ProposalError('There is no draft to insert.');
		const target = await this.vault.getInsertTarget();
		if (!target) throw new ProposalError('Open the note to insert into, place the cursor or select the text to replace, then try again.');
		const proposal = await proposeDraftInsert(this.proposals, conv.id, target, message.draft.text, this.scriptFolder(), resolve);
		for (const m of conv.messages) {
			if (m.draft?.thread !== message.draft.thread) continue;
			for (const id of m.draft.inserts ?? []) {
				const earlier = conv.proposals[id];
				if (earlier && (earlier.status === 'pending' || earlier.status === 'stale')) this.proposals.reject(earlier);
			}
		}
		conv.proposals[proposal.id] = proposal;
		(message.draft.inserts ??= []).push(proposal.id);
		this.store.touch(conv);
		return proposal;
	}

	/** Total tokens reported by the provider across the conversation. */
	conversationUsage(conv: Conversation): Usage {
		let inputTokens = 0;
		let outputTokens = 0;
		for (const m of conv.messages) {
			inputTokens += m.usage?.inputTokens ?? 0;
			outputTokens += m.usage?.outputTokens ?? 0;
		}
		return { inputTokens, outputTokens };
	}

	/**
	 * Re-check the conversation's open proposals against the vault, all of
	 * them or only those for `path`. Returns the proposals whose status
	 * changed so the view can redraw their cards.
	 */
	async refreshProposals(conv: Conversation, path?: string): Promise<ChangeProposal[]> {
		const changed: ChangeProposal[] = [];
		for (const p of Object.values(conv.proposals)) {
			if (path !== undefined && p.path !== path) continue;
			if (await this.proposals.refresh(p)) changed.push(p);
		}
		if (changed.length > 0) this.store.touch(conv);
		return changed;
	}

	async approveProposal(conv: Conversation, p: ChangeProposal): Promise<void> {
		try {
			await this.proposals.apply(p);
		} finally {
			this.store.touch(conv);
		}
	}

	rejectProposal(conv: Conversation, p: ChangeProposal): void {
		this.proposals.reject(p);
		this.store.touch(conv);
	}

	async revertProposal(conv: Conversation, p: ChangeProposal): Promise<void> {
		try {
			await this.proposals.revert(p);
		} finally {
			this.store.touch(conv);
		}
	}

	/** Approve all: apply a turn's pending proposals together, all or nothing (`ProposalEngine.applyAll`). */
	async approveAll(conv: Conversation, batch: readonly ChangeProposal[]): Promise<ChangeProposal[]> {
		try {
			return await this.proposals.applyAll(batch);
		} finally {
			this.store.touch(conv);
		}
	}

	rejectAll(conv: Conversation, batch: readonly ChangeProposal[]): void {
		for (const p of batch) this.proposals.reject(p);
		this.store.touch(conv);
	}

	/** Undo all: revert a turn's applied proposals together, all or nothing (`ProposalEngine.revertAll`). */
	async revertAll(conv: Conversation, batch: readonly ChangeProposal[]): Promise<ChangeProposal[]> {
		try {
			return await this.proposals.revertAll(batch);
		} finally {
			this.store.touch(conv);
		}
	}
}

function newId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
