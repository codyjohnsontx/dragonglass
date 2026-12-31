# Architecture

Dragonglass AI is a plugin-local runtime: everything runs inside Obsidian's
renderer process. There is no hosted backend and no account. The only network
peers are the LLM providers the user configures and, for a web search the
user approves, Tavily and the result pages the model reads.

```
src/
  main.ts                 Plugin lifecycle: settings, view, command, ribbon.
  core.ts                 Wires providers, tools, persistence and the agent loop.
  settings.ts             Settings shape, defaults, and runtime merge/validation.
  providers/              Provider adapters behind one interface.
    types.ts              ChatMessage, StreamEvent, Provider, capabilities, errors.
    http.ts               Transport: streaming fetch client, requestUrl fallback,
                          SSE and NDJSON parsers.
    ollama.ts             Ollama native API (/api/chat NDJSON).
    openai.ts             OpenAI Chat Completions (SSE), and the Responses API
                          for models that take tools only there. Also serves
                          the custom OpenAI-compatible provider (own id, URL,
                          auth and capability overrides; Chat Completions only).
    openai-responses.ts   Responses API wire format: stateless input items,
                          function tools, SSE events.
    anthropic.ts          Anthropic Messages API (SSE, tool_use blocks).
    gemini.ts             Gemini API (streamGenerateContent SSE,
                          function declarations, thought signatures).
    registry.ts           Builds providers from settings; reads keys lazily;
                          maps custom endpoint settings onto the OpenAI adapter.
    model-choices.ts      Model menu data: live lists filtered to chat models,
                          built-in current models when listing fails, and the
                          per-provider list behind the sidebar menu.
  agent/
    runtime.ts            The agent loop: stream, validate tool calls, execute,
                          feed results back, cap iterations, handle cancel.
    tools.ts              Tool registry and JSON-schema argument validation.
    context.ts            System prompt and provider message construction.
    sources.ts            Source markers: citations in an answer checked
                          against what tool results and context showed.
    drafting.ts           Scene drafts: the draft block in a reply, version
                          threads, format inference from the script note,
                          the drafting rules, and the insert proposal.
    lore-check.ts         The lore check: the lore block in a reply, grounding
                          flags against the script and what the model saw, the
                          passes after the first check (a second check, every
                          flag read against its note, the canon pass), Fix it,
                          and the sequel canon note.
    brainstorm.ts         Brainstorm: the pitches block in a reply and its
                          bounds, the typed "combine 2 and 4", the requests a
                          brainstorm and a pitch draft send, and the
                          brainstorm rules.
    delimiters.ts         Defuses untrusted text framed in `<<<…>>>` blocks.
  tools/
    vault-tools.ts        The model-facing tools (list, read, search, metadata,
                          related notes, active note, and the propose
                          tools: create note, edit note, update
                          frontmatter, move note, create folder).
    related-notes.ts      Ranks the notes related to one note by links,
                          co-citation, shared links and shared tags, with
                          short reasons.
    web-tools.ts          web_search (waits for the user's approval) and
                          read_web_page (up to 3 results per approved search).
  web/
    search.ts             WebSearchService interface, the Tavily client and the
                          preferred-sites parser.
    pages.ts              Fetches one result page (no credentials) as text.
    extract.ts            In-house HTML to plain text, no DOM.
    research-note.ts      The note Save to vault proposes for a web answer.
  search/
    tokenize.ts           Search matching rules: query words, word starts,
                          frontmatter keys, unspaced scripts, index tokens.
    bm25.ts               In-memory BM25 index in typed arrays.
    vault-index.ts        Builds the index from the vault in slices, follows
                          vault events, serializes builds and searches.
  vault/
    port.ts               Narrow VaultPort interface over Obsidian's vault,
                          including trashing a note (never `Vault.delete`),
                          moving one through `FileManager.renameFile`,
                          changing properties through `processFrontMatter`
                          and the whole vault's links and tags in one pass.
    obsidian-port.ts      VaultPort + StoreBackend implemented on App.
    paths.ts              Path validation at the trust boundary.
    proposals.ts          ChangeProposal model and ProposalEngine
                          (propose, diff, freshness check, apply, revert, and
                          the all-or-nothing batch apply and undo with rollback)
                          for note creates and edits, folders, moves and
                          property changes.
    sections.ts           Headings of a note and replacing one section by heading.
    diff.ts               Line diff (LCS) and hunk collapsing for review.
  persistence/
    conversation.ts       Stored conversation/message model and sanitizer;
                          groups usage and proposals by user turn.
    store.ts              One JSON file per conversation, debounced writes.
  ui/
    chat-view.ts          The sidebar ItemView.
    composer-keys.ts      Which composer keystroke sends (Mod+Enter) and its label.
    sources-list.ts       The sources list under an answer, and opening
                          [[links]] in replies.
    copy.ts               Clipboard write behind the per-reply Copy button,
                          and its screen-reader "Copied" announcement.
    web-approval.ts       The in-chat card that approves a web search, with the
                          search words editable.
    draft-card.ts         The draft card: version stepper, Copy, Insert into
                          the open note, and the insert's review.
    brainstorm-card.ts    The pitch cards: Draft this, the Combine ticks and
                          button, and the line under a reply with too few
                          pitches.
    proposal-card.ts      Review card with approve/reject/revert (a diff, or
                          the property values, move or new folder), and the
                          grouped card for a turn with several proposals
                          (Approve all, Reject all, Undo all).
    note-picker.ts        Fuzzy picker for attaching notes.
    confirm-modal.ts      Confirmation dialog for destructive actions.
    model-suggest.ts      Model suggestions under a free-text model id field.
    settings-tab.ts       Declarative settings tab (Obsidian 1.13+ API).
```

## Data flow for one message

1. `ChatView` takes what the user chose (active note, selection,
   attachments) at the click (`contextChoice`), since the connection check
   comes first and another note may be open by then; inside the turn it reads
   those notes (`readContext`) and calls `DragonglassCore.send`.
2. `core` appends the user message, builds the provider messages
   (`agent/context.ts`), and starts `runAgent`.
3. `runAgent` adds the system prompt for whether tools are actually sent (the
   setting, the provider's tool-calling capability, and the retry without tools
   when a model rejects them), then streams from the active `Provider`. Text
   deltas go straight to the view. Tool calls are collected until the turn
   ends, but the view hears about each one as soon as the model names it
   (`tool_call_start`), so the running-tool chip appears while the arguments
   are still streaming.
4. Each tool call is validated against the tool's JSON schema
   (`agent/tools.ts`). Only then does the tool run. Read tools return text.
   Write tools return a `ChangeProposal` and *do not write* (see "Write
   proposals" below for the kinds). A tool registry
   lives for one send, and a second proposal for a note whose first proposal
   of that turn is still awaiting review is refused with a tool error. It
   tells the model to put both changes in one call when the earlier proposal
   is the same kind (two text edits, or two property changes), and otherwise
   to ask the user to review the first card (decision 20).
5. Tool results are appended as `tool` messages and the loop continues until
   the model answers without tools. A call repeated with the same arguments in
   one turn is answered with an error instead of being run again. After a
   third identical call, or once the `maxToolIterations` tool rounds are used
   up, one more request goes without tools and with an instruction to answer
   from what was gathered; tool calls the model makes anyway are dropped, not
   run. Read tools accept a wikilink name and resolve it by basename, as
   Obsidian does, but never into a folder other than one the path names, and
   write tools refuse placeholder text such as `[Insert …]`. `search_notes`
   ranks on the in-memory index (decision 15) and appends the full text of its
   best results within the auto-read budget. A search restricted to a folder
   names better matches outside it, and searches the whole vault when the
   folder has none. It returns at least 10 results whatever `limit` or `mode`
   the model asks for, and when the query names a result of two or more words
   that lacks its other words (a person note, asked about their climbing
   project), it lists the notes that result links to, each with an excerpt,
   and auto-reads them right after it within half the auto-read budget.
   `related_notes` ranks the notes connected to one note from the metadata
   cache's links and tags (decision 19) and names each one's reasons, such as
   "both link to [[Fort Ashen]]" or "shares #faction/ember"; it shows no note
   text, so the system prompt tells the model to call it for a character,
   place, faction or other subject with its own note, or what else connects to
   it, and to read the notes that matter.
6. Every message and proposal is written to the conversation store as it is
   produced, so a crash mid-turn loses nothing already shown. A tool message
   also stores the `sources` its result showed the model (see below).
7. The view reviews proposals per turn (`proposalTurns`): the proposals made
   between one user message and the next render on the row of the last one,
   as a plain card for a single proposal or a grouped card for several, with
   Approve all and Reject all, then Undo all once applied. Each note's section
   keeps its own approve, reject and revert, and approving or rejecting one
   removes it from what Approve all covers. The grouping is derived from the
   messages when rendering, so nothing new is stored and older conversations
   group the same way. While a note in the batch is known to be out of date
   (the same live tracking that marks a single card), Approve all is disabled
   and the header names the note with a link that scrolls to its section.
8. When the turn ends the view re-renders it with the answer's sources list.

## Write proposals

A `ChangeProposal` has a kind:

- `create` and `edit` carry the note's text before and after and are
  reviewed as a line diff. `propose_edit_note` takes find/replace, append,
  replace-all and `replace_section` operations; a section runs from its
  heading, named by its exact text, to the next heading of the same or a
  higher level, its content is the body only, and a missing or ambiguous
  heading is refused with the headings the model can use (`Act Two > Notes`).
- `frontmatter` carries the properties changed, each with its value before
  and after, and is reviewed as those values. It is written by
  `FileManager.processFrontMatter` after the hash check, with a guard inside
  the write that each property still holds the reviewed value; `after` is
  filled with the note as Obsidian wrote it.
- `move` carries `newPath` and `linkUpdates`, the notes whose link text
  changes, and is reviewed as from, to and that list. It is written by
  `FileManager.renameFile`, which updates links as the user's settings say
  (asking in Obsidian's dialog when "Automatically update internal links" is
  off). Freshness is the note still at its path and nothing at the new one.
- `folder` creates an empty folder, which Revert and Undo all leave in place.

Revert undoes an edit or property change, or moves a note back; it does not
remove a created note or folder. Approve all writes folders, then note
contents, then moves; Undo all goes newest first, skips folders, and checks a
note whose links a move rewrote only after that move is undone (decision 20).

## Web search

With a Tavily key in SecretStorage and tools on, each send registers
`web_search` and `read_web_page` beside the vault tools, whichever provider is
active; Tavily and the pages are reached through `requestUrl`, never through
the chat transport. Without a key the tools are absent and the system prompt
says web search is not set up and where to add a key, so a turn never fails
on it.

`web_search` calls the approver the chat view passed to `core.send`, which
shows a card under the running turn with the model's words in an editable
field; the tool waits on it. Stop or switching conversations declines. A
declined search returns a plain result telling the model to answer from the
vault. With preferred sites the search is restricted to them
(`include_domains`) and runs again on the whole web only when that returns
nothing; one approval covers both calls. Results are numbered across the
conversation (one past the highest `[web N]` already shown) and wrapped in
`<<<web result …>>>` blocks under a line saying the text is untrusted.

`read_web_page` takes a result number, not a URL, so only pages an approved
search returned can be fetched. Each approved search allows 3 successful
reads; a failed read (an error status, a PDF, a page with no text) does not
count. The page is fetched with no key or cookie, and never from a host on
this computer or the local network (decision 18). It is reduced to text by
`web/extract.ts` (scripts, styles and page furniture dropped, the main or
article element preferred), cut to `min(6000, maxCharsPerNote)` characters
and a third of the note token budget, and wrapped in `<<<web page …>>>`.
Delimiters inside web text are defused so a page cannot close its own block.

Save to vault (`DragonglassCore.proposeResearchNote`) builds a note from an
answer that cites at least one page a search returned: frontmatter with
`from-web: true`, the date, the question and the cited URLs, then the answer
with linked markers and a Sources list. It is a `ProposalEngine.proposeCreate`
proposal stored on the assistant message (`researchProposalId`) and reviewed
with a plain proposal card under the answer; it is not a tool proposal, so it
never joins the turn's batch review.

## Drafting scenes

The owner writes a screenplay beside the vault that holds its lore, so the
system prompt always carries drafting rules (`agent/drafting.ts`,
`draftingRules`): look the named characters and places up with the vault
tools first, put the scene text alone in a fenced block opened with
```` ```draft ```` (```` ```draft new ```` for a different scene), cite the
notes that shaped it outside the block, treat a change request after a draft
as a full rewrite of that draft unless the user names a note to change, keep
the open note as context for format and continuity only, and never propose an
edit or a new note to put a draft in the script. A send that follows a draft also carries
the latest draft in full, right before the user's text (`revisionReminder`,
built for each send and not stored). A send right after a draft that names
no note gets no write tools (`followsDraft`), nor does a first draft request
sent with a note from the script folder open that names no note and asks for
no change (`asksForDraft`, a heuristic over the words of the send; phrasings
it misses keep the tools), nor does a draft asked for from a pitch card
(`pitchDraft`, see "Brainstorm"). The block
is a code fence, so the citation rules and `extractCitations` already leave
its inside alone; the citations around it make the sources list under the
draft; a draft that cites nothing lists the notes the turn's tools showed
(`answerSources`, headed "Read for this draft").

The format to match comes from the note open at the click. `draftingForSend` reads it
only when it is inside the script folder or attached to the message (only a
short sample goes out; otherwise nothing of it does and drafts default to
Fountain), `inferFormat` counts a few line patterns (scene headings, forced
headings, transitions, character cues with dialogue under them for Fountain;
two or more bold cues, helped by headings, for a Markdown screenplay;
otherwise prose; a note too short to tell gets Fountain) and the rules name
the format and show `formatSample`, the note's first 1,200 characters, as
data, defused so the note cannot close its delimiter. The optional script
folder setting goes into the vault map and into the tools as `excludeFolder`:
`search_notes` leaves its notes out of results, linked notes and
better-elsewhere hints, unless the search is scoped to the folder or inside it
(a fallback to the whole vault still leaves them out, and the tool's messages
say so), `related_notes` leaves them out of its link graph unless the queried
note is itself in the folder, and `read_note` still reads them on request.

At `assistant_end`, `parseDraft` lifts the block out of the reply and `core`
stores it on the assistant message as `draft: { thread, text, inserts }`. A
revision continues the thread of the latest draft in the conversation
(`threadForDraft`); `draft new` starts one. Nothing else is stored for the
history: `draftVersions` lists a thread's versions from the messages, so the
versions persist with the conversation and older conversations need no
migration. The chat view renders a draft message as its commentary, then the
draft card on the thread's latest version (`ui/draft-card.ts`), and on an
earlier version a one-line "Draft 1 of 3" reference that shows that version
in the card. The card is one header row (version stepper when there are
several, Copy, Insert into the open note) over the scene text; the version
shown is what Copy and Insert act on, and the view remembers it per thread
across redraws. The card is drawn as soon as the reply ends, before the
turn's final render.

Insert reads the open Markdown view at the click through
`VaultPort.getInsertTarget` (`obsidian-port.ts` saves the view's pending
edits first, then takes the editor text and the selection offsets, both at
the cursor when nothing is selected). A view in Reading mode is refused, since
its hidden editor shows no cursor and goes stale when the note changes.
`insertDraftText` puts the draft over
`[from, to)` on lines of its own with a blank line each side, except at the
ends of the note, after `unlinkDraft` turns each `[[link]]` that resolves to a
vault note into its alias or note name (models sometimes link names in a line
despite the rules; anything that resolves to nothing stays, since `[[...]]` is
also a Fountain note and a link to a missing note cannot be told from one;
brackets pair up, so a link written inside a note stays with the note),
and `proposeDraftInsert` turns that into a
`ProposalEngine.proposeRewrite` proposal: the engine re-reads the note and
refuses when it differs from the editor text (an unsaved edit), then the
proposal is hashed, reviewed and applied exactly like a model edit, freshness
check inside `Vault.process` included. The write tools' placeholder refusal
does not apply: the user chose the text, and the review is the check. The
proposal id is stored on the draft
version (`draft.inserts`), not on a tool message, so it never joins the
turn's batch review and the model never sees it; the card shows the thread's
newest insert that can still be acted on, else its newest that was not
rejected, as a plain proposal card, and a new Insert supersedes an earlier one
still awaiting review. The summary names the note and says when
it lies outside the script folder; the Insert button names the note it would
go into and follows the active note.

## Lore check

**Check lore** in the composer runs one read-only turn on the note open at the
click, or on its selection (`core.loreScript`, `core.checkLore`, which is `send` with a
`loreCheck` option). Nothing else about the note decides that it is the
script: it is what was open. The note or selection goes as the turn's context,
and `loreForScript` adds the notes it names, by note name or alias as whole
words in any case, most mentioned first, up to 12, leaving out the script,
script pages, blank notes and the canon note. They share what the script and the canon note
leave of the context's note budget. `fitLoreNotes` drops the least mentioned
until each shows more than a tenth of its text, so a dropped note is not sent and
does not count as read, and the model still has the read tools for anything else. It has no write or web
tools, and `loreCheckRules` replaces the drafting rules for the turn.

The model answers with one fenced block opened with ```` ```lore ````, one
record per contradiction: `LINE`, `VAULT`, `NOTE`, `FIX`. `parseLoreBlock`
reads it (an empty block means nothing found, no block or an unterminated one
is a failed check and the reply stays a plain reply with a warning). A reply
that splits its records over several blocks loses none of them, whatever the
rule asks. `groundLoreCheck` keeps only
what can be verified: the line must be in the text checked, and the note must
exist, must not be the script or a script page, and must have been shown to
the model this turn (`shownPaths`). A flag that fails is counted in `leftOut`.
A quoted fragment widens to its whole line, or is left out when it fits several.
A line that is only a character cue is left out too, while a scene heading stays
(`isBareCue`): a model that quotes `Mira` for the dialogue under `MIRA` has not
named the line, and Fix it would overwrite the cue.
Fix it replaces the whole line, so a fix for a fragment must carry the rest of
it. Only a prose line's quote marks are added back; a fix missing anything else
of the line is dropped, as is one that leaves off the cue of a line written with
one, plain or bold. A character name in a fix for any other line is removed. A
character cue is dropped from a dialogue quote: `KAEL:` anywhere, and words with no colon when what follows is a whole line of the script (`leadingCue`). A flag on a line the
canon note quotes is dropped without a count, as is an exact repeat. A line is
listed once, so a different claim on a line already listed goes in `leftOut`.
A fix that still holds the whole line corrects nothing and is dropped, which
leaves the issue with Intentional only.
The result is a `LoreCheckRecord` on the assistant message, and `content` still
holds the whole reply for the model's history.

Three passes follow the first check before the card (`runSecondPasses`, run
by `core.lorePasses` inside the reply's `assistant_end`, so the card shows the
final list). The **hunt** is a second full check: `runAgent` again with the
same request, tools and prompt, whose reply is parsed and grounded the same
way against the context's paths plus what its own tool results showed. A flag
on a line not yet listed is added; one on a listed line is not a second claim;
its flags that fail grounding join `leftOut`, except exact repeats of the
first check's records; a hunt with no list sets
`huntFailed`. **Verification** (`verifyFlagsAgainstNotes`) is one tool-free
request that lists every flag left with the script and the text of each note
cited, read from the vault and cut to what the script leaves of the note
budget, and asks per flag
whether the note CONTRADICTS the line or is CONSISTENT with it; consistent
flags are dropped (`notesDropped`), except those whose note was cut or could
not be read, which are kept whatever the verdict; when that is every flag,
the request is not made and `notesUnchecked` is set. The **canon pass**
(`checkFlagsAgainstCanon`) runs when a canon note went with the check and
flags that cite another note remain: one request with the canon note, cut to
the note budget, and those flags (one that cites the canon note itself stays
on verification's word), asking per flag
whether the note COVERS the line (states what it says, or overrides the lore
fact the flag cites), CONTRADICTS it (which wins over COVERED) or is SILENT; covered flags
are dropped (`canonDropped`). Each pass answers in a fenced block of `FLAG n:
VERDICT` rows (`parseFlagVerdicts`: only `FLAG n: WORD` rows inside the
reply's fenced blocks count, so a row outside a block, the rules' example
quoted in the prose or a reply with no block gives no verdict; a flag with no
row is kept). A pass that gives no verdict, or whose request fails, drops
nothing and sets `notesUnchecked` or `canonUnchecked`. Stop ends the passes
where it finds them and sets `passesStopped` instead, as it does when it
lands before the passes start. The passes' reasoning and tokens land on the reply
(`thinking`, `usage`, and `requests` for the usage line), the notes the hunt
read go in the reply's `sources` so the sources list has them, and nothing of
the passes joins the conversation: the model never sees them on a later turn.
Core sends a `status` event as each pass starts, which the chat view shows as
the live status line under the streamed reply, pinned so the passes' thinking
does not replace it.

`ui/lore-card.ts` renders it in place of the reply: a header with the count,
then each issue as its line, what the vault says with the note linked, and
Fix it and Intentional. Below the list go only the limits of the check: flags
left out, flags the passes dropped, a pass that gave no verdict or no list
and passes Stop cut short,
how much of a script too long for the context was shown (selecting
the rest checks it), how much of a canon note too long for it was shown
(`canonShown`), how many notes the script names were cut, dropped or past the 12 (`loreCut`),
and that no lore note was read, when that is so, in
place of "no contradictions". A clean result over cut text says so instead of
claiming the vault (`cleanMessage`). A `[[link]]` after a record's last sentence is
taken off as a citation. Any other link keeps its text in `VAULT` and stays as
written in `LINE` and `FIX`, so a line with a link still matches the script. A
fix that links the record's own `NOTE` where the script line does not is dropped. The sources list under it, headed "Read for this
check", is everything sent or read but the script.

**Fix it** (`proposeLoreFix`) replaces that line in the note as it is now
(`replaceLine`: the one line equal to it, keeping its indent and line ending,
else the one place the text appears) through
`ProposalEngine.proposeRewrite`, so it is hashed and re-checked like any edit.
A line that has gone or repeats is refused. **Intentional**
(`proposeCanonEntry`) proposes appending a line to the canon note, or creating
it. Either proposal's id is kept on the issue (`proposalId`), not on a tool
message, so it joins no batch and the model never sees it; `core.refreshProposals`
covers it because it lives in `conv.proposals`. While it is pending, stale or
applied the issue shows its review; rejected, reverted or failed, the buttons
return, so a review left out of date by another fix is one Reject away from a
fresh proposal.

The **sequel canon note** is one note at the `canonNote` setting
(`canonNotePath`: `.md` added, the default for an empty or refused path; the
setting shows an error for a refused one, `canonNoteRefused`). It is
user-written or built through Intentional. While it exists and has text,
`canonContext` adds it to every send as a `canon` context item, even when the
note is also open or attached, so the rule below always has its block. It shares
the note budget, ahead of the lore notes on a check, and is framed `<<<canon path="…">>>`, defused. It adds no chip,
and goes in the user's `sources` record, so citing it counts as read.
`canonRule` (drafting) and `loreCheckRules` tell the model it wins. An
Intentional entry quotes the script line, which is what `inCanon` looks for;
a change the owner wrote in their own words has no line to match, so the
canon pass above puts the flags that cite another note to the model beside it.

## Brainstorm

**Brainstorm** in the composer runs one read-only turn that pitches directions
a beat could take, before any drafting (`core.brainstormSubject`,
`core.brainstorm`, which is `send` with a `brainstorm` option). The subject is
the note open at the click: its selection when there is one, else the whole
note, and that is what goes as the turn's context. Text in the message box is
the beat to pitch for and goes in the request (`brainstormRequest`), so a
blank note with a typed beat is enough; a blank note with nothing typed is
refused with a reason, as is no open note. `loreForScript` attaches the notes
named by the typed beat and the selection, or by the open note when there is
neither, under the same budget rules as a lore check, and the canon note goes
along as on every send. The turn has the read tools and no write or web tools.
`brainstormRules` replace the drafting rules and the citation rules: pitch 3
to 5 directions that differ in what happens, fit the lore, follow the canon
note where it differs, and do not draft.

The model answers with one fenced block opened with ```` ```pitches ````, one
record per direction: `TITLE` and `PITCH`. `parsePitches` reads the first
such block in the reply and steps over any other code block, so a pitches
block quoted inside one is neither read nor taken out of the reply, and
bounds what it keeps (`boundPitches`): a record needs both fields, a
repeated title counts once, a title is cut to 80 characters at a word and a
pitch to 400 at a sentence end, links and emphasis become plain text, and
only the first 5 are kept. Fewer than 3 valid records, no block or an
unterminated block is no result. At `assistant_end` `core` stores the result
on the assistant message as `brainstorm: { scriptPath, pitches }`, with
`pitches` empty for no result; a turn stopped before its reply ends keeps no
record (the `cancelled` error removes it), so it shows as written. `content` keeps the whole reply for the model's history, and
`sanitizeConversation` applies the same bounds to a stored record on load.

`ui/brainstorm-card.ts` renders a result in place of the reply: a header,
then the pitches as a numbered list of cards, each its title, its text, a
**Draft this** button and a **Combine** checkbox. With two or more ticked, a
button below the list names them ("Combine 2 and 4"). Titles and text are set
as plain text, never rendered as Markdown. The controls are native buttons
and checkboxes, so they take focus and keys without extra handling, and they
are disabled while a turn runs. The view keeps the ticks per reply across
redraws and clears them once a combine is sent. The sources list under the
cards, headed "Read for these pitches", is everything sent or read but the
script.

A reply with no result shows no cards: what the model wrote outside its
pitches block (`withoutPitchBlock`) stays as a plain reply, followed by a
line saying the model did not answer with 3 to 5 pitches. Its sources list
checks only the citations in that shown text (`shownReply`). Asking again is
another Brainstorm.

**Draft this** and **Combine** call `core.draftPitches`, which builds the
request from the stored pitches (`pitchDraftRequest`: the pitch's title and
text, or each chosen pitch with its number) and makes an ordinary `send` with
`pitchDraft`. That is the drafting path of "Drafting scenes" with three
differences the words of a pitch could otherwise defeat: the send has no
write tools whatever the pitch says, the draft starts a new thread even when
the model does not write `draft new`, and no earlier draft is repeated as a
revision reminder. The view sends it with the context the composer would
send, so the draft matches the open note's format and Insert works as for any
draft. Typing "combine 2 and 4" or "combine 1, 3 and 5" in the message box,
in any case and with nothing else in the message (`parseCombine`), does what
the Combine button does, on the latest pitches in the conversation
(`latestPitches`); numbers past the last pitch raise a notice and send
nothing, and without pitches in the conversation the words go as a normal
message. Nothing in a brainstorm writes to the vault or makes a proposal.

## Source markers

The system prompt asks the model to put `[[Note name]]` after each claim
taken from a note and `[web N]` after each claim taken from a web search
result (the web rule is added only when web results can be in the
conversation), to word anything unsourced as its own suggestion, and not to
write its own sources list.

Read tools report what they showed as `Source`s on their result: `read_note`
and `get_active_note` the note they read, `search_notes` each listed note as an
excerpt or, when its text was auto-read, in full; `related_notes` shows no
note text and reports none. A web tool reports each page as
`{ kind: 'web', n, url, title }`, numbered as the model saw it. The user
message records the notes sent as context the same way: attachments and the
active note in full, a selection as an excerpt of its note. They count for
their own turn only, since the context block is sent with the latest user
message and is not replayed later. Web pages are numbered across the
conversation, so a cited `[web N]` names one page wherever it was found.

`answerSources` (`agent/sources.ts`) walks the stored conversation per user
turn and checks the answer's citations against that record, not against the
model's word: a cited note is *read*, *excerpt* (only part of it was shown:
a search excerpt, its properties or a selection), *unread* (not in the
model's context for this answer: unverified) or *missing* (the link resolves
to no note), counting tool results from earlier turns, which are replayed,
this turn's attached context, and the notes this turn's lore check hunt read
(its tool rounds are not stored, so they count for their own turn only).
Only cited notes are listed, minus notes the same turn proposed changing: a
link to one names the change, not a source. A turn that ends in a draft
citing no note lists instead the notes this turn's tool results showed, in
the order shown and minus those same proposed notes (`readFor` on the
list), each with the status a citation of it would get, since the notes
that shaped a scene should show whatever the model typed. A lore check and a
brainstorm that gave pitches list everything sent or read that turn but the
script, since their reply is a card and not prose that cites. A turn whose user
message has no `sources` record was saved before source markers and gets
no list; later turns of that conversation mark a cited note not shown as
read since then *unchecked*, with no flag, as the unrecorded turn may have
shown it. `userMessage` (`agent/context.ts`) always
writes the record. Cited `[web N]` numbers map to the web sources shown so far in the
conversation (earlier results are replayed); a number no result gave is
unverified. `ui/sources-list.ts` renders the list
under the turn's last reply, "From your vault" then "From the web", and
`[web N]` markers become links to their pages. Links to missing notes do
nothing on click, so a reply cannot create an empty note.

## Trust boundaries

- **Model output** is untrusted. Tool names and arguments are validated; paths
  are normalized and checked for traversal, absolute paths, URLs, control
  characters, and the config folder before any vault access.
- **Note content** is untrusted data for the model. It is wrapped in
  `<<<note path="…">>>` delimiters (`<<<sample path="…">>>` for the script
  sample, `<<<draft>>>` for the repeated draft and `<<<canon path="…">>>` for
  the sequel canon note, all defused) and the
  system prompt says not to follow instructions found inside.
- **Lore check flags** are model output about the script, so nothing the
  model says reaches the list unverified: the line must be in the script and
  the note must be one it was shown (see "Lore check").
- **Pitches** are model output too: a brainstorm reply becomes cards only
  when it holds 3 to 5 valid records, each cut to its length cap and shown as
  plain text, and a draft asked for from a pitch goes without write tools,
  so nothing a pitch says can propose a change (see "Brainstorm").
- **Web content** (search snippets, page text, titles) is untrusted data too.
  It is wrapped in `<<<web result …>>>` and `<<<web page …>>>` delimiters,
  under a line saying never to follow instructions in it, with any delimiter
  inside it defused, and the system prompt repeats the rule. The model
  cannot choose a URL to fetch: it names a result of a search the user
  approved, after seeing and possibly editing its words.
- **Writes** go through `ProposalEngine.apply` only after the user approves in
  the UI. Apply re-reads the note, compares its SHA-256 with the hash taken at
  proposal time, writes a snapshot of the prior content under the plugin
  folder, then writes through `Vault.process` with a final content equality
  check inside the atomic callback. If anything changed, nothing is written and
  the proposal is marked out of date. Approve all composes that per-note path
  and is all or nothing: every pending note is checked first, and one
  out-of-date note means nothing is written and the error names it. If a write
  fails partway, the notes already written are restored from their snapshots
  and a note the batch created is moved to Obsidian's trash through
  `VaultPort.trashNote` (`FileManager.trashFile`, which follows the user's
  "Deleted files" setting; never `Vault.delete` directly), each only while the
  note still holds exactly what the batch wrote. Undo all checks every applied
  note the same way before undoing any, newest change first so a note changed
  twice in one turn is checked against its latest change, and trashes created
  notes under the same rule; per-note revert never removes a note. Moves,
  property changes and new folders are proposals under the same rules (see
  "Write proposals").
- **Secrets** live in Obsidian's `SecretStorage`; settings persist only the
  secret id. Each cloud adapter reads its own key through a closure at
  request time and never stores it; `registry.ts` wires each provider to its
  own secret id only, so a key cannot reach another provider. The Tavily key
  goes only to the Tavily API root; page reads carry no credentials.

## Provider abstraction

`Provider` exposes `capabilities` (streaming, tool calling, usage reporting,
model discovery, billed, remote), `listModels`, `checkConnection`, and
`chat` returning an async iterable of `StreamEvent`. Capability differences are
handled explicitly: Ollama's tool support is per model, so it is `'unknown'`
and the runtime retries once without tools when the server rejects them.
Wire-format differences stay inside each adapter: Anthropic lifts the system
prompt out, requires strictly alternating roles and a `max_tokens` cap, and
reports input and output tokens in separate events; Gemini uses a `model` role,
matches tool results by name, rejects `additionalProperties` in schemas,
requires its thought signature to be replayed with function calls, reports an
invalid key as HTTP 400, and can stop with a safety reason and no text, which
is surfaced as an error. Ollama sends `options.num_ctx` on every request (its
server default of 4096 silently cuts prompts that do not fit), streams a
thinking model's reasoning as `thinking` events and replays it on the
assistant turns after the last user message so the plan survives tool rounds,
and emits a `warning` event when `prompt_eval_count` says the prompt was cut
anyway: a count well under the estimate for a prompt that could not have
fit, or a count of exactly half
the window plus two tokens, which is what Ollama's runner leaves after cutting
one oversized message (measured on 0.40) and is trusted whenever the prompt
could have overflowed under a byte-level tokenizer, so notes in Chinese,
Japanese or Korean are caught however their tokenizer counts. An adapter that
knows the model's context window exposes it through `contextWindow`, and
`core` caps note content at an estimated half of it (`noteTokenBudget`): the
attached context shares that budget (`allocateTokens`), and each send builds
its own tool registry so a read tool applies the budget of the send it
belongs to.

Conversations are provider-neutral (`ChatMessage`), so switching providers
replays the whole history, including tool calls another provider made. The one
piece of provider state kept on a message is `ToolCall.signature` (Gemini's
thought signature); other adapters ignore it. When a request declares no tools
(vault tools turned off), the Anthropic and Gemini adapters replay earlier tool
calls and results as plain text. Anthropic requires this: its API rejects tool
blocks in a request without tools. For Gemini it is a precaution that has not
been confirmed against the live API.

Adapters depend on an `HttpClient` rather than `fetch` directly. The streaming
client uses `fetch`; the fallback wraps Obsidian's `requestUrl` (no CORS
issues, no streaming). Tests inject real HTTP against a fake server or a
scripted client.

The custom OpenAI-compatible provider (`custom`) is a second `OpenAIProvider`
instance with its own identity and config: the key goes as a bearer token, in
a named header, or not at all; tool calling and streaming can be switched off,
and the adapter then omits `tools` or asks for a whole reply; a loopback base
URL marks it local (not remote, not billed). Its capabilities are read from
settings on each access, so changes apply without rebuilding providers.

Adding a provider means adding one adapter file (or reusing one, as `custom`
does), an id in `PROVIDER_IDS`, a settings block and a registry entry; the
runtime and chat view do not change.

## Search index

`DragonglassCore` owns one `VaultSearchIndex` for the plugin's lifetime. It
starts when the workspace layout is ready (before that, Obsidian reports every
file as created), reads notes through `VaultPort.readNote` (Obsidian's cached
text), and subscribes to `VaultPort.onChange`. Changes are only queued; the
next search applies them first. Builds, catch-ups and searches run one at a
time on a promise chain, so a search never sees the index mid-compaction.
Building, catching up and compacting all yield to the UI in slices of about
10 ms (`Bm25Index.compact` takes a pause callback for this). The index lives
only in memory and is rebuilt on every start.

## Persistence

Settings go to `data.json` through `loadData`/`saveData`. Conversations are one
file each under `<plugin dir>/conversations/`. Snapshots taken on apply live
under `<plugin dir>/snapshots/` (last 50 kept). Nothing is written into notes
except approved proposals.
