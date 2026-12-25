# pi-handbook

Each conversation keeps a handbook: its purpose, the user's lasting instructions in their own words, and what the
conversation has learned about doing its kind of work. The handbook goes to the model as a prompt section, so it
survives compaction word for word, while compaction itself is unchanged. It is not global memory: each conversation
has its own, and it holds nothing about the user beyond how they want this work done.

## What the model sees

A `<conversation_handbook>` section of the system prompt, at most 12,000 characters:

- **Purpose**: one or two sentences on what the conversation is for and what it is not for.
- **Instructions**: each quotes the user's message, with its date. A newer message from the user overrides them.
- **Learnings**: what the conversation found out, such as where things are, a procedure that worked, an option
  rejected and why. The model is told to check a learning against the current state before relying on it.

An entry can say what it **holds while** (the conditions it rests on: an assumption, a version, when to reconsider)
and what it **points to** (files or addresses).

A changed section reaches the model without costing the prompt cache. It goes in after a compaction, once the cache
has expired, or, on models that take system messages mid-conversation, as an appended patch: at the next turn after
the user's own edits, and at most every four hours for the agent's and the tidy-up's. A restarted conversation keeps
the section the model last had until then.

## Who writes it

- **The agent**, with the `handbook` tool. An instruction must quote the user's message exactly, or the tool refuses
  it; it counts at once. A learning waits for the tidy-up. The agent can flag an entry that turned out wrong or out
  of date: the entry stays in the prompt with the agent's reason beside it until the tidy-up settles it. The agent
  can also write the purpose and read the whole handbook.
- **The tidy-up**, a side request on the conversation's model, asked at low thinking with up to 32,000 tokens for
  its reply. It runs when the conversation has been idle for ten minutes, about once a day; after a failure the next
  automatic one waits an hour, and twice as long after each further failure in a row, up to a day. It reads the
  user's messages since its last run, each with the end of the agent's reply before it. It catches instructions the agent missed, admits or turns down the agent's learnings, settles
  the agent's flags, merges and replaces entries, and labels each message (instruction, correction, repeat or
  other) for the chart. A backlog takes several passes in a row. A pass adds at most one new entry for every ten messages it reads, and never more
  than six, the most important first; replacing and merging entries don't count.
  A handbook holds at most 60 active entries. Over that, the next quiet moment brings a pass even with nothing new to
  read, told to merge and retire entries until it is under, and further passes follow while each brings it closer.
  A learning that merges others keeps their sources. An agent noting a learning while the handbook is full is told
  that it gets in only in place of a less useful one.
- **The user**, in Desk's Handbook view: add an instruction, edit, pin or remove an entry, edit the purpose or
  restore an earlier one. Nothing in the handbook waits for the user: the view asks for no decisions.

The tidy-up returns changes to single entries as JSON, and code applies them after checking each:

- only the user's messages can create instructions: a quote must be in the message it names, in whole words;
- a pinned entry is never changed or removed by the tidy-up; a prohibition ("never", "do not") is never reworded
  or retired by it, and is replaced only by an instruction quoting words the user wrote later;
- any other instruction leaves the handbook when the user's newer words replace it or the work it governed is over,
  and a learning is retired when the work it concerned is finished, each with the reason;
- every pass settles each flagged entry and each learning waiting for it. The model rewords, replaces, retires or
  keeps a flagged entry and admits, rewords or turns down a waiting one; rewording an entry removes its flag and
  admits it. Where the model's reply leaves one out, a waiting learning is admitted while there is room under the
  limit and turned down when there is none, a learning the agent flagged
  has the agent's correction added to its text, and any other flag is dropped with the entry kept;
- a change the checks refuse is listed with the pass in the change log;
- a replaced or retired entry stays in the change log with the reason;
- the tidy-up writes the purpose, and rewrites it when the work has clearly moved on, giving the reason; the
  Handbook view shows the wording it replaced, which the user can restore (and the tidy-up then leaves it alone
  for a pass);
- a learning that has not come up in 30 days of use is retired (days on which the user wrote in the
  conversation, so a quiet month changes nothing).

Each pass records, per entry, whether the work touched it, whether the agent followed it and was corrected, and
whether the user had to say it again.

## Other agents' handbooks

An agent can read another conversation's handbook with the tool's read action and `agent` (a name or ID from
`agent_list`), on any of the user's computers: one on this computer is read from its history, one elsewhere is
asked of that computer's Desk (the `handbook` agent operation). Reading changes nothing.

## Group handbooks

Agents in a group (pi-agents `groups.ts`) also share one: a text file, `groups/<group>.md` in Pi's agent folder, that Desk
mirrors between the user's computers with `AGENTS.md`. The file is the group: the user makes it in Desk, and its heading is
the group's name. An agent in no group reads which groups there are instead, and joins one with `agent_group` when its
continuing work belongs there. The handbook's text follows the agent's own handbook in the section, up to 6,000
characters, and reaches the model when a change to the handbook would. The agents add a line with their file tools when an
instruction or a lesson is for the whole group; the user edits it from Desk's sidebar while the group is chosen there, which
refuses to save over a change made meanwhile. The icon Desk draws for the group is kept beside it. The newest version of the file wins, so two computers' changes within
seconds of each other keep only the later one. The tidy-up leaves it alone.

## History

A new conversation's handbook reads from its first message. In a conversation that existed before this extension,
reading starts where it arrived; **Read earlier messages** in the view reads the rest, after showing the number of
messages and an estimate at API prices.

## Storage

Changes are `pi-handbook/change-v1` custom entries on the branch (`src/domain.ts` folds them), so the handbook
moves with the conversation to another computer, and a branch keeps the handbook it had. The section text the model
last had is a `pi-handbook/published-v1` entry. Helpers and other managed children have no handbook.

## Desk

The footer's book badge shows the number of entries and opens the view: the purpose, the entries with their
quotes, conditions, pointers and use, the learnings waiting for the tidy-up, a chart of the user's messages per day (corrections
and repeats marked) with the days the handbook changed, and the change log. `/handbook` opens it, or prints the
handbook in a terminal.
