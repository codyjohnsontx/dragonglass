# Decision record

Short entries, newest last. Each states the choice and why.

## 1. Plugin-local runtime, no backend

Everything runs in the Obsidian renderer. A hosted service would contradict
local-first and BYOM, add an account, and give us nothing the renderer cannot
do. Revisit only if a provider cannot be reached from the renderer at all.

## 2. Zero runtime dependencies

The bundle has no runtime npm dependencies. The line diff, SSE/NDJSON parsing,
JSON-schema argument validation and path checks are small, well-tested
in-house modules. Options considered: `diff` (jsdiff), `zod`, provider SDKs.
Rejected because each adds bundle weight and supply-chain surface for a plugin
that ships as one `main.js`, and the provider SDKs assume Node or bring their
own HTTP layer that fights Obsidian's CORS and `requestUrl` story. Vitest is
the only test dependency.

## 3. `fetch` for streaming, `requestUrl` as fallback

Obsidian's `requestUrl` bypasses CORS but returns whole bodies, so it cannot
stream. Streaming matters for a chat UI, so the default transport is `fetch`.
Ollama allows the `app://` origin by default and OpenAI and Gemini send
permissive CORS headers, so this works out of the box. Anthropic allows
browser-origin requests only with the `anthropic-dangerous-direct-browser-access`
header; the plugin sends it because the key is the user's own and never
leaves their machine except to Anthropic. Users behind a stricter Ollama config
can switch to the `requestUrl` transport in settings and lose streaming only.

## 4. Secrets in Obsidian SecretStorage

Obsidian 1.11.4 added `SecretStorage` (OS keychain backed) and 1.13.2 added
the declarative `secret` setting control. Settings store only the secret id.
This sets `minAppVersion` to 1.13.2, which is acceptable for a new plugin and
avoids ever writing a key into `data.json`.

## 5. Write tools only propose

The model cannot write. `propose_*` tools compute the full new content, hash
the current content, and hand a proposal to the UI. Apply happens only on user
approval and re-verifies the hash plus the content inside the atomic
`Vault.process` callback. This gives preview, approval, conflict detection and
rollback (snapshot) with one code path.

## 6. Tool calls validated against JSON schema in-house

Tool arguments from the model are validated against each tool's schema
(types, required, enums, integer bounds, nested arrays/objects) before
execution. Invalid calls are reported back to the model as tool errors rather
than aborting the turn, which lets capable models self-correct.

## 7. One JSON file per conversation

Conversations are stored as individual files under the plugin folder rather
than inside `data.json`. A corrupt or huge conversation cannot block settings
load, and writes are proportional to the active conversation. Files are
sanitized on load; malformed ones are skipped.

## 8. Declarative settings tab

The settings tab uses `getSettingDefinitions()` (1.13+) so settings are
searchable in Obsidian's settings search and validation is consistent. Nested
provider settings are addressed by dotted keys through
`getControlValue`/`setControlValue`.

## 9. Ollama tool support probed, not assumed

Ollama returns HTTP 400 for models without tool support. The adapter maps that
to `unsupported_tools`; the runtime retries once without tools and tells the
user. Capability is therefore `'unknown'` rather than a hardcoded model list
that would go stale.

## 10. Fake provider server for tests and in-app checks

Adapters are tested over real HTTP against a small Node server that speaks the
Ollama, OpenAI, Anthropic and Gemini wire formats with scripted behaviour, and
rejects the request shapes the real Anthropic, Gemini and OpenAI Responses APIs reject. The same server backs
the in-app end-to-end check, so the chat, tool loop, diff and apply path were
exercised in a real Obsidian instance without a live model.

## 11. Provider differences live in adapters, history stays neutral

Anthropic and Gemini were added without changing the runtime or the stored
conversation format. Each adapter converts the neutral `ChatMessage` history
to its wire format on every request (merging turns, moving the system prompt,
sanitizing foreign tool-call ids, stripping unsupported schema keys), so a
conversation can move between providers at any point. The only provider state
stored on a message is Gemini's thought signature on `ToolCall.signature`;
for tool calls another provider made, the Gemini adapter sends Google's
documented placeholder signature (`skip_thought_signature_validator`).

## 12. Anthropic output cap is a setting

The Messages API requires `max_tokens` on every request and the right value
depends on the model. It is a user setting (default 8192) rather than a
hardcoded per-model table that would go stale. Gemini and OpenAI need no cap.

## 13. OpenAI Responses API stateless, per model

GPT-6.1 Sol and Terra take tool calls only through the Responses API, so the
OpenAI adapter sends those models (and any model whose Chat Completions tool
error points at `/v1/responses`) there and keeps everything else, including
the custom endpoint, on Chat Completions. Requests are stateless
(`store: false`, full history as input items each turn) rather than chained
with `previous_response_id`, which would keep conversations on OpenAI's
servers and tie history to one provider. Reasoning items are not replayed:
keeping their encrypted content would mean storing provider state on messages
(decision 11), and without it the model reasons afresh at each tool step, as
it does over Chat Completions. Function tools are sent with `strict: false`
because strict mode, the Responses default, requires closed schemas with every
property required.

## 14. Search matches any word and ranks by coverage

`search_notes` used to require every query word, so a local model asking for
"project meeting" got one note of the many that mention either word, then
narrowed further into empty results. Small models phrase queries as several
loose words, so a note now matches if it contains any of them. Query words are
lowercased and stripped of surrounding punctuation (quotes, commas, question
marks) but keep inner characters, so `2024-10` and `c++` still work. Common
words such as "and" or "the" are dropped unless nothing else is left: under
any-word matching they would otherwise match almost every note. A word matches
only at the start of a word in the note, so "risk" finds "risks" but "ai" does
not find "email" or "said"; the same rule applies to names, headings, body
counts and excerpt placement. The word start is found by checking the
preceding character in code rather than with a regex lookbehind, which older
mobile WebViews cannot parse. Words in Chinese, Japanese, Korean, Thai and
similar scripts match anywhere, since words there are often written without
spaces or carry attached particles: "会议" must find "今天的会议记录". A
character of those scripts also ends the word before it, so "python" finds
"我在学习Python编程". A letter shared between scripts, such as the prolonged
sound mark ー, belongs to them by its Unicode Script_Extensions, so "sql" finds
"サーバーsql". Frontmatter key names such as
`date:` or `tags:` are not searched, so "date" does not match every note with a
date property; their values still are. Results rank by how many distinct words a note
contains, then by a score that weighs a word in the note's name over one in a
heading over occurrences in the body, which count at most three times so a
repeated word cannot bury a note that matches more of the query. Each
result shows `Name (path)` so the model sees the wikilink form, which words
matched, and an excerpt of the body (frontmatter skipped) around the passage
where the most matched words sit together. The old numeric score is not shown:
it meant nothing to the model. `mode: "all"` ranks notes with every word first
(it was strict AND until decision 15 backfilled it).
There is still no stemming or semantic search. Ranking is superseded by 15;
the matching rules stand.

## 15. Search index in memory, with note text in results

Every `search_notes` call used to lowercase and scan every note on the UI
thread: about 205 ms per call at 20,000 notes inside Obsidian, linear in vault
size, and its ranking counted "project" the same as "Nimbus", so at that size
the answer note came first for under half of the questions in a generated
benchmark (`scripts/retrieval-lab/`). Search now runs on a BM25 index
(`src/search/`) built from the vault's cached note text when the layout is
ready, in slices that yield to the UI (0.8 s in Node for 20,000 notes), and
kept current from vault create, modify, delete and rename events, which are
queued and applied before the next search so a burst of edits costs one
re-index per note (0.06 ms each). Postings are typed arrays in one block with
the dictionary sorted, plus a small delta compacted from time to time: about
10 MB at 20,000 notes. Searches take 2 to 7 ms there.

Compaction is sliced like the build: every pass over notes, terms and postings
pauses every few thousand items and yields when the 10 ms slice is used up,
new terms are merge-sorted with pauses and merged into the already sorted
dictionary instead of one `Array.sort`, and the rebuilt arrays replace the old
ones only at the end. Catching up on a renamed folder yields between notes.
Measured at 20,000 notes (`bench-search.ts` for Node; a disposable Obsidian
1.14.5 profile for in-app, with DevTools CPU throttling at 4x to approximate a
phone), longest synchronous stall:

| | build, including the final compaction | catch-up after renaming two folders (10,457 notes) |
|---|---|---|
| one-shot compaction, Node | 30.6 ms | 262 ms |
| sliced, Node | 10.2 ms | 12.7 ms |
| sliced, Obsidian | 10.1 ms | 13.6 ms |
| sliced, Obsidian at 4x throttling | 22 ms | 19.7 ms |

No task of 50 ms or more was observed in Obsidian in either sliced case.

Obsidian reports a folder rename as one event for the folder followed by one
per file inside it. Catch-up first handled each path on its own: the folder
re-indexed every note under it, each file event re-indexed it again, and each
old file path, already gone with the folder, scanned the whole index looking
for notes under it. Catch-up now sorts a batch into notes, folders and gone
paths, finds the notes under new folders in one pass over the vault, drops
gone paths in one pass over the index, and re-indexes each note once. For a
5,730-note folder renamed in a 20,000-note vault in Obsidian with 4x CPU
throttling, catch-up fell from 17.0 s (10.2 s of CPU in the plugin, mostly
that scan) to 0.56 s (0.2 s), with no long task either way. The rename itself
blocks Obsidian's UI thread for 426 to 470 s at 4x with the plugin loaded or
not; the CPU profile puts it in Obsidian's own
rename handling, not in this plugin, which only queues the events then.

The matching rules of 14 are kept exactly, so a note matches the same queries
as before: an index token is a run of letters and digits starting at a word
start, a query word matches every token it is a prefix of (one sorted range),
characters of unspaced scripts each start a token with the character after
them, and a query word with punctuation inside ("2024-10", "c++") or a longer
unspaced word needs all its tokens and is then checked against each candidate
note's text. A test compares the index with a word-start scan of every note on
generated notes. Only ranking changed: BM25 (k1 1.2, b 0.75) over weighted
counts (a word in the name counts three times, in a heading twice), so rare
words outweigh common ones and long notes do not win on volume; a word the
query word only starts ("video" for "vi") counts a quarter, which ranks the
exact word first without dropping the match. Ranking by the number of matched
words first scored worse on the benchmark and was dropped.

The index is not persisted. Building takes about as long as loading a saved
copy would, and a file would add stale-state handling and sync conflicts for
users who sync their config folder. No dependency: the index is a few hundred
lines.

A faster, better-ranked search alone did not change how a local model behaves:
in live runs qwen3:8b still answered from 160-character excerpts or guessed
paths instead of reading. So `search_notes` appends the full text of its best
results in rank order, in the `<<<note>>>` delimiters `read_note` uses, within
a token budget (the **Note text in search results** setting, 4,000 tokens,
never more than a quarter of the context window), then names the results not
shown in full. A result that does not fit is cut if at least half of it fits
and skipped otherwise. With a cloud provider this sends up to that much note
text per search, about one `read_note`.

Two smaller fixes came from the same runs. `list_files` caps a folder listing
at 500 entries like the recursive one: a folder of 1,910 notes cost one run
200 s of prompt processing. A note path with a folder no longer resolves to a
note of the same name in another folder: a guessed `Meetings/X.md` was
silently read as `Projects/X.md` and answered from; the error now names that
note and the model decides.

A local model also passes `search_notes` a folder it picked from the vault map
before seeing anything: in live runs qwen3:8b restricted almost every first
search to `Projects` or `Meetings`, including for a warranty kept in a daily
note and for a project whose owner is only reachable through `People/`. Telling
it in the parameter description to leave the folder out did not change that,
so the result does the work: a restricted search with no match returns the
whole vault's results and says so, and one whose matches outside the folder
rank higher names up to three of them first. The folder still narrows a
search that is answered inside it.

One question still failed every run: the climbing project a person owns, whose
note never says "climbing" and is reachable only through the person's note.
The model asked for one result or for every word and cut the answer off, and
when it did find the person note it did not follow its links. So a search
returns at least 10 results whatever `limit` it asks for, `mode: "all"` fills
up to that with notes that have some of the words, and when the query names a
result of two or more words that lacks the other query words, the notes it
links to are listed with an excerpt and read in full right after it. They get
at most half the auto-read budget so the ranked results keep the rest; a
one-word name is a topic, not a person, and does not trigger this.

## 16. Batch apply is all or nothing

A turn that proposes several notes is reviewed as one card, derived from the
conversation at render time (every proposal between one user message and the
next) rather than stored, so conversations saved before batches existed group
the same way. The model gets one proposal per note per turn: a second
`propose_edit_note` or `propose_create_note` for a note whose first proposal
is still awaiting review is refused with a plain tool error telling it to put
every change to that note in one call (decision 20 keeps that advice for
changes one call can carry), so each card is one note built against what the
user sees. Approve all and Undo all are all or nothing: every note in
the batch is checked first, and one out-of-date note means nothing is written
(or undone) and the error names it; the header also disables Approve all as
soon as the live freshness tracking knows a note changed, and the click-time
check stays as the backstop. Each write still goes through the per-note apply
path of decision 5 (hash re-check, snapshot, equality check inside
`Vault.process`); the batch composes those steps rather than bypassing them.
If a write fails partway, the notes already written are restored from their
snapshots and a note the batch created is moved to Obsidian's trash through
`FileManager.trashFile`, which follows the user's "Deleted files" setting
(the plugin never calls `Vault.delete` directly), and only while the note
still holds exactly what the batch wrote; a note the user has since changed
is left as it is. Undo all follows the same rule for created notes, while
per-note undo still never removes a created note. A partial apply was
rejected because the user approved the set as a whole, and a batch left half
applied is the state they can least reason about. Telling the model which
proposals were approved is a separate item.

## 17. Source markers checked against tool results

Answers about the vault are only useful if the user can see where each claim
came from and tell a read note from a guess. The model cites `[[Note name]]`
(a working link) or `[web N]` after each sourced claim and words anything
else as its own suggestion; Dragonglass renders the sources list itself,
grouped "From your vault" and "From the web".

The list is grounded in what the model was actually shown. Options
considered: trust the links the model typed; parse note paths back out of the
stored tool result text; or have each tool report what it showed as
structured `sources` on its result, stored on the tool message. Typed links
alone would present a note the model never opened as a source. Parsing result
text ties the list to output formats that change for the model's sake (search
results gained auto-read and linked notes within a few releases). Structured
sources cost one optional field on stored tool and user messages and let a
cited note whose text was not in the model's context be marked unverified,
and one only partly seen (a search excerpt, its properties or a selection) be
marked as such. A user message saved before this has no sources record, so
its turn gets no list and its links stay plain links rather than all showing
as unverified; in later turns of that conversation a cited note the record
does not show as read is left unflagged, since the old turn's replayed tool
results may have shown it. The list holds only cited notes: listing notes read
but not cited put a box under nearly every reply, since the active note is
sent by default.

The `[web N]` format, the "From the web" group and `WebSource` exist before any
web tool so the internet fallback only has to report its pages; the prompt's
web rule stays off until then so a local model is not told about results it
cannot get.

## 18. Web search runs in Dragonglass, after approval, through Tavily

The vault is the first source, but a lore question it cannot answer should
not end there. The owner chose the shape in an interview and Tavily from a
comparison of search services (free 1,000 searches a month with no card, a
domain filter, no terms against keeping results).

Options considered for who runs the search: each provider's own web search
(OpenAI, Anthropic and Gemini have one), or Dragonglass calling one service
itself. Provider search would give each provider different results, citations
and costs, and none for Ollama, which is the default. Calling Tavily from the
plugin gives every provider the same tool, results and `[web N]` markers. The
key lives in SecretStorage beside the provider keys; without it the tools are
absent rather than failing mid-answer, and the prompt says where to add one.

Every search waits for approval in the chat, showing the words editable,
because the query is the one thing that leaves the machine for a third party
and it can carry vault content. One approval covers the preferred-sites
search and its widening, and up to 3 page reads from its results, so a useful
answer needs one click rather than four. The model names a page by result
number, not URL, so it can never make Dragonglass fetch an address it made
up (a link that smuggles vault text out in its query string, say). A read
that fails does not use up the allowance; there are at most five results, and
repeating a read is refused.

Pages are read in-house rather than through Tavily's `raw_content` or
extract endpoint: the plugin has no runtime dependencies, a page read costs
no search credit, and the text the model gets is the same whatever service
found the page. The extractor is a small regex pass over HTML (no DOM, so it
runs in tests): it drops scripts, styles and page furniture and prefers the
main or article element. It cannot read pages that build their text with
JavaScript; the snippet remains. Text is cut to 6,000 characters, and to a
third of the note token budget when the context window is known.

A page read refuses result URLs whose host is on this computer or the
local network: loopback, unspecified, link-local, RFC 1918 and IPv6 ULA
addresses, and localhost and `.local` names. Results are untrusted, and a
local endpoint's reply would otherwise reach the model, which may be a cloud
provider. The check is on the URL alone. A public page that redirects to a
private address, or a public name that resolves to one, is a known residual:
`requestUrl` follows redirects without showing them, so catching that needs
a redirect-aware transport, which is left for the owner to decide on.

Web text is framed the way note text is, with stronger delimiters: every
result and page sits in a `<<<web …>>>` block under a line saying it is
untrusted, delimiters inside it are defused, and the system prompt says
never to follow instructions found in web content.

Results are numbered across the conversation rather than per turn, so a
`[web 3]` cited two turns after the search still names one page; the sources
list resolves numbers against every web result shown so far.

Save to vault proposes a new note rather than writing one, through the same
ProposalEngine path as the model's own proposals, with `from-web: true`, the
date, the question and the cited URLs in its properties so web research is
never mistaken for canon. It is stored on the answer, not on a tool message,
so it does not change what the model sees or join the turn's batch review.

The adapter sits behind a small `WebSearchService` interface (query,
domains, result count) so another service, Exa being the runner-up, is one
file. No live Tavily key was available when this was built; the client
follows Tavily's API reference and the fake server answers in that shape.

## 19. Related notes ranked by link structure with Adamic-Adar weights

Asked about one character, the model should also see the lore connected to
it that a word search would not find: the event two characters both appear
in, the place a faction is ruled from. `related_notes` ranks the notes
related to one note from the metadata cache alone (resolved links and tags,
one pass through a `VaultPort.linkGraph()` read), so it costs no note reads
and needs no index of its own.

Evidence counted: a direct link in either direction, co-citation (a third
note links to both), shared outgoing links and shared tags. Options
considered for weighting the shared kinds: a flat point per shared item, or
the Adamic-Adar weight 1 / ln(degree) of each shared neighbour. Flat points
let a hub dominate: every note an index note links to would be "linked
together" with every other, and a tag on half the vault would count as much
as a tag on two notes. Adamic-Adar keeps the evidence explainable (each
reason names the shared note or tag) while a rare connection outweighs a
common one. A link from the note asked about counts 2, above any single
shared neighbour (at most 1 / ln 2), so the notes a character page names
rank highest however many it names. A link to it counts
2 / max(1, ln(out-degree of the linking note)): never more than a link from
the note asked about (a note with one or two links ties with it, and ties
fall back to path order), while a link from an index or list note of 200
notes counts about 0.38. A shared outgoing link is divided by the same
max(1, ln(out-degree)) of the related note, so an index that links to the
character and to all of its lore collects little from "both link to" either,
and such notes do not crowd out the connected lore. Path order breaks ties,
so the result is deterministic; it shows 10 notes by default and at most 25,
with a count of the rest. The tool lists connections, not text, so it
reports no sources: the model reads the notes that matter before citing
them, and a note it cites from the list alone shows as unverified.
Embeddings stay out (roadmap: semantic retrieval only if measured to help).

## 20. Folder, move, property and section changes are proposals too

Creating a folder, moving or renaming a note, changing its properties and
rewriting one section by heading go through `ProposalEngine` like any edit:
the tool proposes, the user reviews and approves, and apply re-checks the
vault first. They join the turn's batch review and its one-proposal-per-note
rule; a move claims both its old and its new path. The rule stays for a
property change to a note whose text change is waiting (or the reverse): the
second card would go stale as soon as the first applied, so the refusal tells
the model to ask the user to review the first card, rather than to write the
properties as raw YAML in `propose_edit_note`. Approve all writes new
folders first, then note contents, then moves, so a note can go into a new
folder and an edit to a note that links to a moved note is checked against
the text it was proposed on before Obsidian rewrites that link. Obsidian
indexes a note's links some time after it is written, and `renameFile` only
rewrites links it has indexed, so a move waits until the notes the plugin
just wrote, and the notes an earlier move rewrote links in, are indexed (at
most five seconds); otherwise a link added in the same batch could be left
pointing at the old name, or a second move could read link positions from
before the first one's rewrite. Undo all goes newest first, so moves are
undone before the notes whose links they rewrote, and those notes are checked
when they are undone rather than up front.

A move goes through `FileManager.renameFile`, so links follow the user's
"Automatically update internal links" setting; with it off, Obsidian asks
in its own dialog and the apply waits for the answer. The review lists the
notes whose link text changes: every note linking to it when the name
changes or the new name is shared, otherwise those that link by path.
Undoing a move moves the note back (Obsidian rewrites the links again, in
the user's link format) and leaves a folder the move created, as any created
folder is left. Only a refused move and an Approve all rollback remove such
a folder, while it is empty, because those leave the vault as it was.
Forcing link updates regardless of the setting was rejected: the setting is
the user's statement of how renames should behave.

Property changes go through `FileManager.processFrontMatter`, so Obsidian
writes the YAML. Because its output is not known before the write, the
review shows each property's old and new value instead of a text diff, and
the guard inside the write is per property: each changed property must
still hold the value reviewed. The tool's `value` takes a string, number or
boolean as given, and a text value for a property the note already holds as
a number or checkbox keeps that type when it spells one. A new property's
type is never inferred from other notes: the review could not show it. Undo
restores the snapshot when the note is exactly as written, and otherwise puts
each property back through `processFrontMatter` while it still holds the
written value, so an edit elsewhere in the note, including a link Obsidian
rewrote, survives.

Section replace is an operation of `propose_edit_note` (`replace_section`)
rather than its own tool, so every text change to one note stays one
proposal and one diff. A section runs from its heading to the next heading
of the same or a higher level. Boundaries follow Markdown, since a heading
the parser missed would put the sections after it inside the rewrite:
indented and underlined (setext) headings count, an empty heading ends a
section but cannot be named, and headings in frontmatter and fenced code do
not count. A fence opened after a list marker ends at a less indented line,
as its list item does. The heading is named by its text exactly as the note
has it (trimmed, case-sensitive, without `#`s), and `content` is the section body
only: the heading line stays and is never taken from `content`, so content
that starts with the same heading keeps it. Looser matching (any case,
`## Act Two`) was dropped: it made headings differing only in case ambiguous
and added spellings nothing needed. A missing heading is refused with the
note's headings listed, and an ambiguous one with each candidate and the
heading it sits under, which the model can name as `Act Two > Notes`. That
path is read only when no heading has the whole text, so a heading that
contains `>` can still be named exactly.

A new folder is never removed by Revert or Undo all, as a created note is
never removed by Revert; the review says so. Rolling back a failed Approve
all does remove a folder it just created while the folder is empty, and so
does a move that fails after making its folder, so a refused move leaves the
vault as it was.

## 21. Drafts are a block in the reply; versions are the messages

The owner wants Dragonglass as a writing assistant for a screenplay whose
lore the vault holds: draft a scene in the chat, revise it there, then put
it in the note. An interview fixed the shape: drafts land in the chat first
and one click inserts them through the normal review; the format is read
from the script note, Fountain when there is nothing to match; the
characters and places are looked up first and cited like an answer's
sources; every revision is a full rewrite with the earlier versions a click
away; insert replaces the selection or goes at the cursor; the script is the
open note, with an optional script folder so script pages are not lore. It
ships in three builds: drafting, then a lore check with a sequel canon note,
then brainstorm cards. This is the first.

How the model hands over a draft: a `draft_scene` tool with the text as an
argument, or a marked block in the reply. The tool would put the scene in
tool-call arguments, which small local models produce unreliably for long
text and which do not stream, and the reply would then need separate text to
cite the lore. A fenced block opened with ```` ```draft ```` streams like any
reply, is written reliably by every model tried, and is a code fence, so the
citation extractor already ignores its inside and the model cites the lore
in the prose around it. The block is parsed when the turn ends; an
unterminated block (a stopped turn) is not a draft. Small local models
often put nothing but the block in the reply, so no citation and no sources
list; since the point is to show which notes shaped the scene, a draft that
cites none lists the notes the turn's tools showed the model, under its own
heading so it does not read as the model's own citation.

How versions are kept: a separate draft store with its own history, or the
messages themselves. Each revision is a whole message anyway, so a draft
message carries the text and a thread id, and the thread's versions are
listed from the conversation when rendering, the way proposal batches are.
Nothing new is persisted, nothing can drift from the chat, and older
conversations open unchanged. A revision joins the latest thread unless the
model opens the block with `draft new`: the cost of a forgotten `new` is one
extra version in a thread, while the opposite default would lose the
history of a revision the model forgot to mark.

How a revision finds its target: the system prompt alone, or the draft beside
the request. With qwen3:8b the rule alone did not hold: a note attached to the
send sits next to "make Kael colder" while the draft is further back, so the
model rewrote the note or looked it up to find the draft. A send that follows
a draft now repeats the draft in full just before the user's text. It costs
one scene of prompt on those sends and is not stored. That fixed the target
but not the habit: the model still patched the note with the draft's lines,
stopped only by a failed find. So a send right after a draft that names no
note gets no write tools. The cost: "add that to his file" straight after a
draft needs a [[link]], a `.md` path or the word note before it can propose an edit.

How the format is matched: a Fountain parser, a model-side guess, or a few
line patterns. The owner asked for the note's own conventions, read from the
note, and the choice only decides which short instruction and sample the
model gets, so a parser is more than the decision needs. `inferFormat`
counts scene headings, forced headings, transitions and character cues with
dialogue under them against bold cues (two at least) and headings, with
Fountain as the default when the note is too short to tell, and the note's opening goes to
the model as a sample so it can match what the counts cannot describe. The
sample and the format go only when the open note is inside the script
folder or attached to the message: the open note is the script by the
owner's choice, but a public plugin should not send an unrelated private
note (a journal, say) with every message. Otherwise neither is sent, drafts
default to Fountain, and the rules tell the model that no script note is
shared, so it asks which note the scene is for when it should match one and
can read a note the user names with the read tools.

How Insert writes: a direct editor replace, or a proposal. Writes still never
write (decision 5). In Reading mode Insert refuses and asks to switch to
editing: there is no visible cursor to honour, the hidden editor sits at the
top of the note and goes stale when the note changes, and falling back to the
end of the note is a placement nobody asked for. Otherwise the insert reads the
editor at the click (selection or cursor), after saving the view's pending edits and waiting briefly for a
save already under way (the blur from the click starts one) to reach the
vault, builds the whole new note
text and goes through `ProposalEngine.proposeRewrite`, which refuses when
the vault still differs from the editor and otherwise hashes the note like
any edit; apply re-checks the hash inside `Vault.process`. It does not refuse
placeholder text as the write tools do: that guard stops a model proposing
before it has the content, while Insert is the user's click on a draft they
have read, and a beat such as `[Insert song lyrics]` may be what they want,
so the diff review is the check. The proposal
hangs off the draft version rather than a tool message, so it is not part
of the turn's batch review and is not replayed to the model, which was told
not to propose script edits itself. The draft goes in on lines of its own
with a blank line each side, since screenplay elements are blank-line
separated and a scene pasted mid-line is never what was meant.

The script folder is a setting rather than inferred: it only exists to keep
script pages out of the lore the model searches, the open note is the script
either way, and inserting outside the folder is allowed and said in the
review, since a scene may be drafted into an outline or a scratch note.

## 22. Lore check is a block in the reply; canon goes with every send

This is the second build of decision 21: flag where the script contradicts the
vault on relationships, timeline or voice, list each issue with the line and
the note, offer a fix and a way to say the change is deliberate. The interview
fixed that shape and that a sequel canon note overrides the original lore. The
open questions were how the model hands issues over, how far to trust them, how
the lore reaches the model, and how the override works.

How the model hands over issues: a `report_issues` tool, JSON in a block, or
labelled records in a block. A tool has the problems decision 21 found for
drafts, and a check is read-only, so it would be a tool that changes nothing
only to carry a list. JSON fails whole: one unescaped quote in a line of
dialogue loses every issue. Records under ```` ```lore ```` with `LINE`,
`VAULT`, `NOTE` and `FIX` lose at most the record that is malformed, and the
parser takes what qwen3:8b writes: bold labels, wrapped values, the cue with
the dialogue, `None` for no fix, and a record that says no change is needed. An empty block means nothing was found;
no block is a failed check, kept as a plain reply with a warning, because
"no contradictions" is a claim that needs an answer behind it.

How far to trust a flag: a flag acts on the script, so what can be checked is
checked (`groundLoreCheck`). The line must be in the text checked, and the note
must exist, must not be the script or a script page, and must have been shown
to the model this turn. A flag that fails is dropped and counted, and the card
says how many, so a check that lost flags does not read as a clean one. This
cannot tell whether the model read the note correctly: a kept flag's claim can
still be wrong, which is why the card shows the claim beside the note link and
every action goes through a review.

How the lore reaches the model: this is not in the interview and came from
measuring. With the read tools alone the model chooses what to look up, and a
small local model chooses badly: it made one useless call in one run and then
cited no note at all. So the check also sends the notes the script names
(`loreForScript`): any note whose name or alias appears as a whole word, most
mentioned first, up to 12. That
needs no model judgement, costs nothing beyond the note text, and leaves the
tools for what the script does not name. The cost is privacy, so it is in the
settings text and the README: a check sends those notes to the provider without
the model asking. Dropping the tools was rejected, since a contradiction with a
note the script never names needs them.

Measured with qwen3:8b on one fixture, a scene with four planted contradictions
and a clean scene over 12 lore notes, five runs each. With the tools alone, on
an earlier build, it found 11 of the 20 plants at about 150 seconds a check, and
one run found none. With the named notes, on the final build, it found 11 of 20
at about 76 seconds, per run 3, 2, 3, 3 and 0, with no false extras. The run
that found none paraphrased every line (`Mira remembers Oren...`), so leaving
those flags out was correct. The notes halve the time and take the choice of
what to read away from the model, which is why they go along. They found no more
plants on this measure, and five runs on one fixture cannot separate small
differences.

They come after the script and the canon note in the token budget. An even
split across every item let a dozen long notes cut a scene that fit on its own,
and selecting the rest met the same split; it cut the canon note too, newest
entries first, so a change in the owner's words could fall out of what is meant
to override the lore. So the script and the canon note get their caps first and
the lore notes share the remainder, on the one allocation (`contextCaps`) behind
both `formatContextBlock` and `shownChars`. A note that would show a tenth of
its text or less is not sent at all, least mentioned first, and its room goes to
the rest: a sliver sent would still count as read and could back a flag or a
clean result, and a few notes the model can use beat a dozen it cannot. If the
canon note is still cut, the card says how much reached the model, as it does
for the script. It also counts the notes cut, dropped or past the 12, and a clean
result over any cut text says "in what fit" rather than claiming the vault.

The same runs show what a small local model can do to a clean script: it flagged
4 lines in 3 of the 5 runs, and 2 runs were fully clean. An earlier build flagged
something in every run, such as "He died in the mine" against notes saying the
mine fell in and killed him. On that build, telling it that a contradiction means
both cannot be true, and that other words for the same fact agree, did not help:
six false flags before the rule, seven after. Why the final build flags less is
not established: the prompt changed, and this is five runs. The rule stays because
it says what the check means, but no wording removed false flags. The card's
claim beside the note link is the defence: a false flag is read and ignored, and
nothing is written. A second pass that asks the model about each flag is the
obvious next step and is not built.

Two things the runs showed could be fixed in code. The model puts the character
cue in front of the line with no colon (`MIRA I remember`), and those flags were
left out as unverifiable, which cost real finds. A cue cannot be told from the
start of a sentence by its shape (`MIRA I` is two capitalised words), so words in
front of a quote count as a cue only when what follows is a whole line of the
script. And between a tenth and nearly a third of the fixes were the wrong line
with a remark added, so a fix that still holds the whole line is dropped and the
issue keeps only Intentional. Those figures replay the recorded replies through
the final parser, since neither change alters what the model is sent.

Fix it replaces the whole line, so a fix is only used if it can be shown to be
that line. Telling a fragment from a rewrite by comparing the fix's length with
the line's garbled some lines and silently dropped text from others, whatever
the thresholds, and adding back punctuation doubled it. So only the quote marks
of a prose line are added back, because `unquote` took them off, and a fix that
carries the rest of the line stands as the corrected line. Any other fix is
dropped, leaving Intentional, as is one that leaves off the cue of a line written
with one. That loses Fix it where a model answers a fragment with a fragment,
which the rules do not ask for.

A check's reply cites in its records, so the citation rules are not sent on a
check, and the card's list is always what was sent and read. Models link anyway,
and a link's place in a sentence cannot tell a citation from a word the sentence
needs: `son of [[Aldric]].` looks like `only child [[Kael]].`, and naming the
record's own `NOTE` does not settle it, since `[[Kael]] has no sister.` can cite
Kael. So only a link after a value's last sentence goes. Inside `VAULT` a link
keeps its text, which at worst repeats a name (`only child Kael.`) and never
breaks a claim. `LINE` stays as written, so a script line with a link still
matches and a line with a citation added is left out. A fix that links the
record's own `NOTE` where the script line does not is dropped, leaving Intentional,
because it may be a citation and taking the link out may take a needed word.

How canon overrides: as data the model reads, and as a filter where a filter
can be exact. The canon note goes with every send as its own context item,
framed and defused like any note, because drafting needs it as much as the
check does and a drafter that has to look it up may not. That spends context
and sends the note to the provider with each message, which is why it is
limited to one named note, shares the note budget and is listed in the privacy
text. An Intentional entry quotes the script line, so a flag on a line the canon
quotes is dropped in code (`inCanon`) and that line is never flagged again. A
change the owner wrote in their own words has no line to match, so it rests on
the prompt rules and the model taking them in. Matching those in code would
mean judging meaning, which is the model's job and not one a filter can do.
So a line recorded through Intentional is reliable, and canon in the owner's own
words depends on the case. Measured the same way, on the final build: a line
recorded through Intentional was flagged in 0 of 3 re-checks in the app, while
another line that disagreed with the lore and was not recorded was flagged in 2
of 3, which is correct. With the sister as an owner-worded change, it was flagged
in 0 of 5 runs, and the other three plants were found 10 times of 15. With a
changed birthplace, a line that agrees with the canon note was flagged in 3 of 5
runs against 4 of 5 with no canon note, so that entry barely moved the model. In
the app the same entry left a line on the card in 2 of 3 checks, and both flags
cited the canon note itself for a line that agrees with it. Telling those apart
takes judgement about meaning, so this is not a parser fix. Drafts rest on the
same delivery and are not guaranteed to follow the canon note either. With a
changed birthplace that only the canon note held, 4 of 5 runs gave a draft and
all 4 used it, but every run with the canon note also called write tools (15
calls over the 5), against 1 of 3 control runs with no canon note. Those calls
are proposals awaiting review, so nothing is written, but the fifth run gave no
draft at all. Both limits are accepted for now; a second pass is separate work.
Decision 24 later took the write tools away from the draft requests it
recognises.

What Fix it and Intentional are: proposals, like Insert. The proposal hangs off
the issue rather than a tool message, so it joins no batch and is not replayed
to the model. The fix replaces that exact line in the note as it is at the
click, and is refused when the line has gone or repeats, because a fix computed
from an old check should not land on the wrong line; the review's hash then
covers everything after the click. While an issue's proposal is pending, stale
or applied the buttons are hidden, since offering a second proposal on the same
line invites the second to go stale; reject or undo brings them back.

## 23. A lore check runs three passes after the first: a second check, a reading of each flag against its note, and the canon pass

Decision 22 left two limits measured on qwen3:8b: a canon change in the
owner's own words barely moved the model (an agreeing line flagged in 3 of 5
runs against 4 of 5 with no canon note, and in the app the flags cited the
canon note itself), the clean scene drew false flags in 3 of 5 runs, and 11 of
20 planted contradictions were found. The owner chose to address all three in
one build ("verify and hunt") rather than the canon case alone, and to leave
the write tools on draft requests for a later build (roadmap).

Why passes and not a better first prompt: decision 22 already found that no
wording removed the false flags, and that the model's variance between runs
is large (per run 3, 2, 3, 3 and 0 of 4 plants). A second independent run
turns that variance into coverage, since two runs miss different lines, and
a reader with nothing to find is a better judge of a flag than the finder was.
So the passes are three separate requests with three narrow questions, not
one request asked to do everything: the hunt is the first check again, the
verification shows each flag beside the text of the note it cites and the
script and asks only whether the note contradicts the line, and the canon pass
shows the flags beside the canon note and asks only whether the note covers
the line, by saying what it says or by overriding the lore fact the flag
cites (the canon note is the owner's word on what holds in the sequel, so a
flag resting on lore it overrides is not a real problem). A line the canon
note makes false stays flagged even then. Narrow questions also keep the verdict format trivial (`FLAG n:
WORD` rows in a fenced block), which a small model writes reliably; the parser
reads only those rows, inside the reply's blocks, because loose prose read as a
verdict could drop a true flag and the rules' own example row quoted around
them is not a verdict, and the example row names
the verdict that keeps a flag for the same reason.

Order: hunt, then verification, then canon. Verification runs over the hunt's
flags too, so a second run's false flags get the same reading as the first's.
The canon pass is last and only with a canon note, over whatever is left that
cites another note (why, at the end of this decision).

What a pass may do: drop, never add or rewrite. Verification drops a flag the
model finds consistent with its note, shown in full (with no cited note
shown in full the request is not made and the card says the flags were not
read again), the canon pass drops a flag the canon note covers or whose lore
it overrides, and the hunt adds a flag only on a line not yet listed (a line is
listed once). A pass that gives no verdict, or whose request fails, drops
nothing and the card says so (`notesUnchecked`, `canonUnchecked`,
`huntFailed`), on the rule from decision 22: a flag shown is read and ignored,
a true flag dropped is lost. Every drop is counted on the card, so a check
that lost flags to a pass does not read as a check that found less.

Cost: a check is now two to four model requests instead of one (the first
check and the hunt, then verification and the canon pass when there are flags
for them), plus any tool rounds in the first check and the hunt,
about three times the first turn on a local model, and the hunt runs on a
clean first check too, since a miss is most likely exactly then. The passes'
tokens and requests land on the reply so the usage line is honest about it.
The owner accepted the time for the coverage.

What stays out of the conversation: the passes are internal to one reply.
Their messages are never stored, the hunt's tool rounds are not stored as tool
messages (an orphan tool result would break the replay to another provider),
and the notes the hunt read are recorded on the reply's `sources` so the
"Read for this check" list is complete. The passes' reasoning is appended to
the reply's thinking, so the owner can read why a flag went.

Measured on qwen3:8b with the same lab as decision 22, five runs each, the
shipped code against the branch base (figures also in the PR that introduced
the passes and in the README). On the planted scene the passes found 16 of 20
against 13 (per run 4, 3, 2, 4, 3 against 4, 1, 4, 2, 2), with no false flags
either way; the hunt added 1 and verification dropped 2 true flags, both the
Varrow plant citing Kael's note, which has no year. The clean scene drew 2
false flags in 2 of 5 runs against 3 in 2 of 5; verification dropped 8 of the
10 flags the two checks raised, and the two that survived ("He died in the
mine" and "My father would have hated this", both against Oren's note) are
consistent only through The Collapse note, which the flags did not cite. On a
short scene with no canon note the hunt added 3 and verification dropped 3,
one of them "You were born in Frosthaven" read as consistent with "grew up in
Ashfall", for 8 of 15 real contradictions against 9: the price of a reader
with only the cited note. With the owner-worded sister canon, the agreeing
line reached the card in 0 of 5 runs both ways (the first check flagged it
once and verification dropped it against Kael's note), and the other plants
were found 10 of 15 against 7. With the Frosthaven canon, an agreeing line
reached the card in 0 of 5 runs against 4 of 5: verification dropped two such
flags, which cited the canon note for a claim the line agrees with, and the
canon pass dropped two that cited Kael's note; the real Council contradiction
was caught 2 of 5 both ways, before citing the canon note's birthplace claim
and now citing Kael's note, both times found by the hunt. With the scene
reversed so its lines contradict the canon note, the canon pass dropped none
of the six flags that reached it, and the lines were caught 6 of 10 both ways.
Median check time went from 16 to 93 seconds to 59 to 214 on these scenes,
since a check is two to four requests and verification reads whole notes; no
run of the 30 took over 5 minutes, though an earlier measurement saw the model
think in circles on the canon-versus-lore tension for 98 minutes and give no
list. Pass verdicts are read only from `FLAG n: WORD` rows inside the fenced
block, so a reply that restates the format or gives no block changes nothing.
Two earlier measurements were discarded for lab faults: one where the lab
could not resolve a flag's cite of the canon note, and one where it could not
hand the canon note to the verification pass; Obsidian's vault does both.

The canon pass later stopped reading flags that cite the canon note itself. On
a second made-up vault, five qwen3:8b checks of a scene that contradicts the
canon note raised 14 such flags, all real; verification kept all 14 and the
canon pass called 8 of them covered. The two flags it dropped rightly, on a
scene that agrees with the canon note, both cited a lore note. "Does the canon
note cover this line, or override the lore the flag cites?" has no sense when
the note cited is the canon note, and whether that note contradicts the line is
what verification has just been asked, so code leaves those flags out and no
prompt changed. The price is a flag that cites the canon note for a line that
agrees with it (seen in the runs above) when verification does not drop it: it
now stays on the card, where Intentional settles it, instead of getting a
second reading that lost more than half of the real ones.

Measured with the change on the same two scenes, before and after, with one
small local model (qwen3:8b), five runs each on two short test scripts. On the
scene that contradicts the canon note, 15 of 15 contradictions were caught
against 6 of 15, and the canon pass dropped none of the real flags against 8.
On the scene that agrees with it, 7 of 10 were caught against 8, the 3 misses
never raised by the model; the canon pass dropped 1 flag the note covers,
rightly, and there were no false flags. The first scene drew 4 false flags
against 2, all the same one, about the harbour bell against a lore note: the
model raised it in 4 of 5 runs instead of 2, in the checks that run before the
changed code, and the canon pass was asked about it and kept it every time,
before and after.

## 24. A first draft request goes without the write tools, recognised by its words

Decision 22 left drafts with the canon note present calling write tools: with
a sequel canon note, qwen3:8b proposed note edits beside the draft in every
run, and once instead of it. A revision after a draft already went without the
write tools (`followsDraft`, decision 21); nothing recognised the first ask.

How a draft request is recognised: a heuristic over the send's words, a model
classifying each send first, or withholding the tools whenever a canon note
and a script note are both present. A classifying request costs 20 to 60
seconds a send on a laptop model, and the blunt rule would take the tools from
"edit Kael's note" sent from a script page. `asksForDraft` counts a send as a
draft request when the note open at the send (`draftingForSend`) is inside
the script folder, so a lore note open outside it keeps its tools, attached or
not, and attaching a script note does not count while a lore note is open; it
asks for scene text ("draft ..." as an ask, "a rough draft", or
write, compose or sketch with scene, dialogue, beat, exchange, lines and the
like); it names no note in the sense `followsDraft` uses (a [[link]], a `.md`
path, the word note or the open note's title) nor says notes; and it asks for
no change ("add", "insert", "put", "update", "create", "rewrite", "revise",
"fix" and the like). The change words count in their base form; only edit,
update, append, insert, rewrite and revise (and "additions") also count
inflected ("edits", "updated", "revised"), while verbs a scene narrates
("save", "change", "move", "remove") count only as written, so "Draft the
scene where Mira saves Kael" is still a draft request. Only the phrasings the
lists catch go without the tools; misses keep today's tools, so the word lists
lean toward missing. The cost is on the other side:
"Draft the gate scene and propose any lore changes it needs" says "changes",
not "change", so it counts as a draft request and loses the write tools; naming
the note keeps them. A false positive costs that one send its write tools,
while the draft still arrives and Insert puts it in the note through the
review.
"How should I write this scene?" counts as a draft request; it needs no write
tools either.

Measured on qwen3:8b with `DragonglassCore.send` itself outside Obsidian,
five runs each, on the Frosthaven scene whose lines say Ashfall, asking for a
three-line scene where Kael names his birthplace. With the canon note, before
this decision the send offered all five write tools and every run called them
(8 edit proposals over 5 runs); after it the send offered none and no run
called one. Before, the runs gave 5 drafts, all with Kael born in Frosthaven;
after, 5, all Frosthaven (1 also mentions Ashfall). Without the canon note no
run called write tools, before or after, and the drafts all said Ashfall (4 of
5 before, one being a malformed reply, and 5 of 5 after). Median time with
canon was 55 seconds before and 62 after.

## 25. Brainstorm is a turn of its own; pitches are a block; a pitch draft is a draft send

This is the third build of decision 21: before drafting, 3 to 5 directions a
beat could take, shown as short pitch cards, each with a "draft this" button,
and a way to combine pitches, for example "combine 2 and 4". The interview
fixed that shape, that the lore is looked up automatically and shown with the
same sources list as an answer, and that the sequel canon note overrides the
original lore. The open questions were how a brainstorm starts, how the model
hands pitches over, what happens when it hands over something else, and how a
pitch becomes a draft.

How a brainstorm starts: rules in every system prompt that tell the model to
pitch when asked to brainstorm, or an action of its own. Rules in every prompt
leave the model to decide whether a send is a brainstorm, and decision 24
measured what a small model does with a choice like that. A **Brainstorm**
button beside Check lore makes the turn explicit, like the lore check: the
plugin knows the reply must be pitches, can withhold the write and web tools,
and can swap the drafting and citation rules for brainstorm rules, so a reply
is never half pitch and half scene. The subject is the selection or the open
note, and text in the message box is the beat, which costs no second input
and lets a blank scene note start from a typed beat. Typing "brainstorm ..."
and sending stays an ordinary message with an ordinary reply, since
recognising it by its words would repeat decision 24's heuristic for a click
the button already offers.

How the lore reaches the model: as for a lore check (decision 22), the notes
named go along without the model asking (`loreForScript`), and the read tools
cover the rest. The naming text is the typed beat and the selection, since
that is what the pitches are about; only with neither does the open note
name them, so a long scene does not crowd out the notes for a one-line beat.
The cost is the same privacy cost as the check, and the README says so.

How the model hands pitches over: a tool, JSON, or labelled records in a
block. The reasons are decision 22's: a tool that changes nothing only to
carry a list, JSON that fails whole on one unescaped quote, against records
under ```` ```pitches ```` with `TITLE` and `PITCH` that lose at most the
malformed record. The parser takes what small models write around the labels
(bold, list numbers, a quoted title, links) and makes the values plain text.
It reads one block, the first opened with ```` ```pitches ````: the rules ask
for exactly one, and accepting other fences or merging several blocks would
be leniency no model has been measured to need.

What happens to a bad answer: cards are drawn only for 3 to 5 valid pitches.
More than 5 are cut to the first 5, since the extra ones are still pitches.
Fewer than 3 is not a brainstorm, and showing one or two cards would hide
that the model fell short, so the reply shows without its pitches block,
with a line that says the model did not answer with 3 to 5 pitches. A Retry
button that asked again with the same beat and selection was dropped: the
Brainstorm button already asks again, and a second way to start the same
turn was more to keep correct than it saved. Titles and pitch text have length
caps, cut at a word or a sentence end, because a model that writes a scene
into a pitch would otherwise produce a card as long as a draft. The same
bounds run when a stored conversation loads, so an edited or older file
cannot draw cards the parser would have refused.

How a pitch becomes a draft: Draft this and Combine send a draft request
built from the stored pitches through the one `send` path, with a
`pitchDraft` flag, and the reply is a normal draft card with versions, Copy
and Insert. A second drafting path was rejected: everything a draft needs is
already there (decision 21). The flag exists because the
recogniser of decision 24 reads the words of a send, and here the words are
the model's own pitch: a pitch that says "Kael rewrites the ledger" or names
a note would otherwise keep the write tools, and a pitch draft after an
earlier draft would be taken for a revision of it. So a pitch draft never has
write tools, always starts a new draft thread, and carries no revision
reminder. The request quotes the pitch text in the user's turn, so the model
drafts from what the card showed, not from its memory of the reply.

How "combine 2 and 4" is read: by the chat view, before sending, as the
Combine button typed. It counts only when the whole message is "combine N
and M" or "combine N, M and K" (any case) and the conversation has pitches;
it acts on the latest ones. Other wordings ("combine pitches 2 & 4", "combine
2 with 3") go to the model as ordinary messages, so other chat text is never
taken for a combine. Both the typed form and the ticks stay: the settled
design quotes the typed form, and the cards need a visible control. Numbers past the last pitch raise a notice and send nothing, since
drafting some other combination would be a guess. A model reading the phrase
was rejected: it would have to recall the pitches from its history, and a
small model does not reliably.

Verified with the scripted model in the unit tests and in a real Obsidian
instance on a disposable vault: cards from a typed beat, a selection and the
open note, a reply with two pitches showing the line, Draft this,
Combine by mouse and by keyboard, the typed combine, the draft inserted
through the review, and the vault's notes unchanged throughout. Not run
against a local or hosted model: how often a small model answers with 3 to 5
valid pitches, and how well a draft follows the pitches it was given, are
unmeasured.
