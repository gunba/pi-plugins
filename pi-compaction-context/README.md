# Compaction context

Writes compaction summaries the way Claude Code does, and briefs from the prompt cache, and tells the model how much context is left.

- **Compaction.** When a conversation that is not on Codex compacts, the model that ran it writes a detailed summary
  of the whole conversation, asked as one more turn of it, and the summary replaces it. The request follows Claude
  Code's: text only, an `<analysis>` block and then a `<summary>` block with nine sections (the user's requests and
  intent, key concepts, files and code, errors and fixes, problem solving, every user message, pending tasks, current
  work, and the next step with the user's own words). `/compact <focus>` adds the focus as additional instructions.
  Only the `<summary>` block is kept.
  - While the conversation's prompt cache is warm, the request it last sent is reused byte for byte, followed by the
    reply and tool results since and the summary request, so the provider reads the conversation from its cache and
    nothing new is cached. Otherwise (the cache expired, the context overflowed, the model changed, or the API is not
    Anthropic's) the conversation is sent again in full with its own system prompt, tools and thinking level. After an
    overflow, the oldest tool results and then the oldest messages are left out until it fits.
  - On Antigravity, whose server takes about 180 KB at once, the summary is asked for as one more turn of the
    conversation's running Antigravity session; without one, the conversation is shortened and read to a helper session
    in parts (`antigravity.ts`, see `pi-antigravity/README.md`). Files and skills are put back only while the summary,
    the kept messages and the system prompt still fit in what a new Antigravity session is sent.
  - Pi needs a kept entry, so the last reply and its tool results (or the newest message after it) stay as they were.
    Claude Code keeps nothing; a session too short for Pi to compact cannot be compacted manually either.
  - The summary is usually written before it is needed (`ahead.ts`), as OpenCode does, since the conversation
    otherwise waited about 100 seconds for it at each compaction. After a turn that leaves the context within 40,000
    tokens of Pi's compaction threshold (about what 95% of conversations add in the 150 seconds a summary can take),
    the summary of the conversation so far is requested in the background from that turn's cached request, and held.
    When compaction is due, it is used, waiting for it if it is still being written, and every message after the turn
    it covers is kept as it was. It is set aside, and the summary written as above, when the user gives `/compact`
    instructions, the model changed, the turn it covers is no longer on the branch, or the messages after it come to
    more than 40% of the threshold. Only requests the cache can carry are used this way, so not after the cache expired
    or on APIs other than Anthropic's.
  - After the summary come where to find the full history (`conversation_search`), the instruction to carry on without
    recapping or asking again what was answered (but still asking for approval not yet given), and what Claude Code
    puts back: the current contents of the five files most recently read, edited or
    written (up to about 5,000 tokens each, otherwise a note to read them again), the skills loaded since the previous
    compaction (`SKILL.md`, up to 5,000 tokens each and 25,000 in all), the plan unless it is complete, and the watches
    still running. A skill not read again since the previous compaction is left out: in a conversation that runs for
    months, every skill it ever read would otherwise come back after every compaction.
  - A failed summary (an error, a reply cut off at the output limit, or no summary) is retried with Pi's retry
    settings when the failure is transient, then cancels the compaction and holds automatic compaction as
    `pi-context-window` does. Pi's own summary is never used. Codex conversations use Codex Wire's own compaction.
- **Briefs.** Desk's "What do I need to know?" brief on the latest turn is written the same way, from the cached
  request. A brief on an earlier turn, or once the cache has expired, is written from a copy of the conversation up to
  that turn's reply, sent in full. While the user is away, one is written after a turn that edited files or made many
  tool calls, from the cached request only.
- **Context left.** Each tool result ends with the tokens left before the automatic summary (`context-left.ts`), worked
  out from the provider's own count for the reply that made the call. A section of the system prompt says what the number
  means and that work goes on after the summary. The last 40,000 tokens before a summary aren't counted: a model that
  sees a few thousand left puts its work off until the summary, or ends its turn with nothing to bring it back. The line
  is saved with the result and never changed. Desk doesn't show it.

`/compaction-context` shows how the last summary was written: ahead of time, from the cached request, or from the whole
conversation and why.
