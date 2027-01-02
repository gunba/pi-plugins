# Conversation search

Two native tools search retained Pi histories through Desk:

- `conversation_search` finds passages using full-text search and local embeddings.
- `conversation_read` expands a returned reference along the selected branch: the passage first, then in reading
  order `before` messages before its own and its own up to it, and the rest of its own and `after` messages after it.
  When `max_chars` is reached, what came before goes first, so reading on through a long message never loses its rest.

They are deferred tools in the `memory` namespace, available through `tool_search`,
including to helpers that inherit them. They do not start another agent,
add history automatically to prompts, or require a new API key.

```js
const result = await tools.conversation_search({
  query: "why the new control was missing after updating",
  project: "pi-plugins",
  before: "2026-10-01",
  limit: 8,
  max_chars: 8000,
  description: "Find the earlier diagnosis of the missing control."
});
```

Use `conversation_read` with a result's `reference` and the returned `server`.
References identify native evidence, not arbitrary file paths. The model, and
programs, read each passage under a line with its short reference, conversation,
folder, speaker and time; the response's computer, session and entry IDs and the
index's counts stay out of their context, except a line about the index when it
is incomplete. Retained identical copies can preserve a reference
when a file or conversation moves. A removed reference fails rather than opening
an unrelated file.

Omit `query` for status. `server` selects a computer by its exact announced name or
ID. By default, a single available computer that keeps copies hosts the search;
multiple hosts require an explicit choice. `server: "local"` explicitly uses this
computer, with only its local histories when it is not a search host. Status can
also be requested from a named source computer that supports synchronization.

`project` and `agent` filter folder and conversation-title substrings. `session`
selects a native session ID. Date-only bounds are UTC; timestamps require an
explicit time zone. `after` is inclusive, `before` exclusive. `include_tools`
defaults to true. Search returns at most 30 passages; search/read responses default
to 12,000 characters and accept a 2,000–24,000-character budget. Status has bounded
diagnostics rather than a passage budget.

## Hosting and sharing

Sign the computers into the same owner-controlled Desk workspace. In
**Settings → Sync & cache**, under the selected computer:

- **Send this computer's conversations** publishes its retained searchable text.
- **Keep copies and host conversation search** makes that computer a search host.
  This is normally the workspace server.

Text travels over Desk's existing authenticated, encrypted computer channel. The
routing relay does not index it. The chosen search host is trusted with decrypted
history, just as a computer keeping recovery copies is trusted with those copies.
Its search database lives under `<Desk data directory>/search/index.sqlite`.

Source capture and inference run in a separate process at the lowest CPU priority, so a
crash or a long backfill cannot stop or slow the host; Desk restarts it if it stops.
Capture starts with the authenticated workspace connection, or an explicit local
search. Native files are checked periodically; indexing is not a synchronous view
of every running agent. Older hosts without this capability and computers that
have not synchronized are reported as coverage gaps. Existing recovery copies
are not silently promoted into an independent permanent search archive.

The native tools contact only this profile's recorded loopback host and keep its
operator credential out of tool arguments and output. Desk workers receive their
host-data location automatically. Standalone Pi uses its profile's installation;
for an unmanaged custom data directory, set `PI_DESK_DATA_DIR` explicitly. Missing
profiles do not cause a search for another profile's credentials. No host is
started or updated by a search request.

## What is indexed

Only the branch selected in each conversation is searchable. A rewind hides later messages, tool results
and summaries, including from existing references and the context around other hits. Choosing the old
branch again makes it searchable again. The native history and the index keep the other branches for
recovery. Another conversation that quotes a discarded message has a copy of its own.

Desk sends the selected position to the index even when no new message has been written. Each source
resolves that position to its nearest searchable ancestor and announces it to the search host. Like new
messages, the change reaches other computers when they sync. When several copies of the same native
session are available, search uses the newest in scope. Old indexes derive the current branch from
the recorded parents and the last passage until the computer shares its saved selection.

Capture covers native files in the profile's `sessions` and `subagents/sessions`
roots, the configured session directory, and managed files outside those roots.
Previously discovered external files remain tracked after their conversations
close. Arbitrary backups or unknown custom directories are not scanned.

Included:

- user and assistant text;
- native compaction/branch summaries and recognized agent reports/follow-ups;
- tool-result text in a separate keyword lane.

Excluded:

- hidden reasoning and image/binary blocks;
- tool-call arguments and unknown UI-only custom messages;
- direct search/read results, and nested tool results carrying their origin marker;
- explicitly excluded native sessions and their secondary histories.

Common credential-shaped values are redacted before storage and transfer. This is
not a general personal-information sanitizer or a boundary for an untrusted server.
New assistant reports remain native history, even if they discuss earlier evidence.
Speaker labels are native roles: a `user` record can also contain automation or a
delegated task. Historical content is not current permission or a new instruction.

A record larger than 64 MiB is skipped with an index warning. Complete records are
checkpointed; unfinished trailing JSONL records are retried. Appends verify the
entire previously indexed prefix, so an in-place rewrite followed by an append
cannot silently preserve obsolete text. An unavailable directory or changed volume
identity suspends deletion rather than treating missing access as an empty archive.

## Retention

Search is a derived index, not a second retention authority:

- A successful source inventory removes deleted or excluded files from the host's
  index. Unreferenced text, FTS entries and vectors are removed together; database
  free space is reclaimed incrementally.
- Source-declared expiries remain enforceable when a computer is offline.
- Disconnecting or failing to enumerate a directory does not delete its last-known
  history. Deletions made while offline take effect when synchronization resumes.
- Turning source sharing off withdraws its published index on connected search
  hosts. It does not delete the original native files.
- A move or fork does not erase text that still has another retained native source.
  Late transfers/inference cannot revive deleted evidence or overwrite a new text
  row that reused an old database ID.

The native SDK does not provide a disk-history TTL here: closing, compacting, or
pruning resident context does not delete the JSONL history. Those files remain
searchable until the source actually removes or excludes them. Search does **not**
inherit recovery copies' separate 30-day inactivity window or invent a new TTL.
It does not provide cryptographic erasure of OS backups or a global "forget this
fact" operation across other retained conversations quoting the same information.

On each source computer, optional local settings are stored at
`<Desk data directory>/search/settings.json`:

```json
{
  "semantic": true,
  "exclude": ["native-session-id", "native-root-session-id"]
}
```

`exclude` applies to that computer's original histories; a root ID also excludes
its secondary histories. `semantic: false` disables this host's embeddings while
retaining keyword search, and `ranking: false` the choosing of results by a model.
Original files are never changed by these settings.

## Retrieval and resources

SQLite FTS5 supplies keyword candidates, from one index of messages and one of all
text for tool results; natural text also has normalized, 768-dimensional
embeddings. Tool results are not bulk-embedded. Cosine search over every embedding
and weighted reciprocal-rank fusion combine the lanes, with session variation to
keep one long transcript from occupying every result. Project, session, date,
workspace and speaker restrictions apply before candidate limits. Reads follow
searchable ancestry and stop at ambiguous branch splits.

A classifier then chooses the results. TypeSafe's Jev reads the first 100 matches
beside the query and the description the agent gave its call, and judges whether each
states a fact that is needed. Those that do are returned, best first, and the best three
always. When fewer than ten seem to help, a small model (Claude Haiku, or the cheapest
ChatGPT one) reads the best eight and writes up to three further searches, whose results
Jev reads too. On 175 real searches the search's own order returned 45% of the needed
facts, and this 73%, with fewer passages; the method is in `search-rank.ts`. It adds about
half a second, or three seconds with a second search, and costs about a tenth of a cent.

This sends the query, the description and the matching passages to TypeSafe, and when
little was found the best eight to Anthropic or OpenAI, with the search server's
sign-ins. `"ranking": false` in its settings (above) turns it off. Without a TypeSafe
sign-in, or when it doesn't answer, results are in the search's own order.

One process answers searches one at a time, so each has to be quick. On 2 January
2027, with 5.2 million passages (3.7 million texts, 318,000 of them messages) on the
workspace server, 150 real searches took a median of 0.17 s, and the slowest 0.6 s.
What keeps them quick:

- a keyword result must hold one of the question's rarer words (at most 40,000
  texts hold those); scoring every text with any of the words took up to 3.5 s;
- a filter that leaves at most 50,000 passages lists them first, rather than
  checking each match against it;
- embeddings are scored in memory, by WebAssembly SIMD;
- the counts in a response are ones at hand, and nothing scans all texts: those no
  passage uses any more are noted as their passages go.

The model is
[`paraphrase-multilingual-mpnet-base-v2`](https://huggingface.co/sentence-transformers/paraphrase-multilingual-mpnet-base-v2/blob/4328cf26390c98c5e3c738b4460a05b95f4911f5/README.md),
by Sentence Transformers, under Apache-2.0. The pinned quantized ONNX model and
its tokenizer total about 288 MB. Downloads are size/digest checked; there is no
unversioned model selection. This implementation uses masked mean pooling,
normalization, and a 256-token input cap. Stored passages are at most 1,000
characters; unusually token-dense passages can be truncated for embeddings while
their full stored text remains keyword-searchable and readable.

ONNX Runtime uses CPU only. On multicore machines it reserves at least a quarter of logical CPUs and
caps inference at 16 threads. Messages are embedded one at a time, newest first, so
that a question waits for at most one: about 0.1 s for a long passage on the
workspace server, where a batch of 16 took 2.5 s. The process uses roughly 1 GiB
with 318,000 embeddings in memory. Initial backfill can take hours on a small
server, but keyword search remains available and status reports the backlog.

Indexing uses no paid inference API and sends no history to an embedding vendor.
The server pays ordinary storage/CPU costs. Returned passages
enter the calling agent's context and its configured model provider, with the
normal usage costs. `mode` distinguishes `hybrid`, `keyword`, `context` and
`status`; partial coverage must not be interpreted as "this never happened."

The design follows the useful retrieval pattern in
[Turnbook, formerly graph-mind](https://github.com/goyohan0611-png/turnbook): local
embeddings plus keyword retrieval and bounded source expansion. It does not
introduce a graph database, a separate search daemon, or a generative model call
to summarize each document. Choosing among candidates follows
[Retrieve, Expand, Decide](https://arxiv.org/abs/2612.51072).

For development, use the repository's `npm --prefix pi-desk ci --ignore-scripts`
installation path and rebuild the required keyring dependency as usual. CPU ONNX
binaries are bundled in the pinned package. If manually running its install script
on Linux/x64, set `ONNXRUNTIME_NODE_INSTALL=skip` to avoid unnecessary CUDA downloads.
