# Agents

Lets an agent start and talk to other agents, and start helpers.

- An **agent** is a conversation of its own in Desk, on any of the user's computers, that the user opens and talks to.
  Desk asks the user before one starts, unless the user asked for it.
- A **helper** does part of one agent's work in the background. It shares that agent's computer and folder, and reports
  back to it when it finishes ([`subagents/README.md`](subagents/README.md)). Others call these subagents; so does the
  code, where agents are primary and helpers secondary.

## Tools

| Tool | Purpose |
|---|---|
| `agent_start` | Start an agent with a task, on any computer (`computer`, `cwd`), with an optional `model` and `reasoning`. `context: "copy"` gives it the conversation so far. `asked: true` says that the user asked for it, so it starts without a confirmation. It doesn't report back. |
| `helper_start` | Start a helper with a task, with `context` `copy` (the conversation so far, the default), `fresh`, or a number of recent turns. `wake: "all"` holds an idle agent's wake until the last such helper finishes. |
| `agent_send` | Message an agent by name, or a helper by path. `wake` (default) starts an idle one on the message, and reopens a closed agent; `files` sends copies to an agent's computer. |
| `agent_list` | This conversation's helpers, and agents and computers: `query` finds them by name, folder, description, group or computer name, closed ones included unless `offline` is false; without a query, `offline` adds closed ones. |
| `agent_resume` | Reopen a closed conversation on any computer without sending it anything. |
| `agent_stop` | Interrupt a helper's turn (it keeps its work), or close an agent this conversation started. `keep: true` closes it as Desk's "Close until needed" does: it stays in the sidebar and its watches go on, reopening it. `keep: false` removes it from the sidebar and ends its watches. Omitted, it is kept when it has watches. |
| `agent_group` | Join one of the user's groups of conversations as the agent's own work fits, or leave it with an empty `group`. Moving other agents and making a new group are only for when the user asks (`asked: true`, which also marks the change as the user's own choice). Loaded with `tool_search`. |
| `agent_move` | Move this conversation to another computer when the user asks: it continues there from its note, with its history. Loaded with `tool_search`. |

Agents name each other as `agent_list` shows them: by name, by name and computer (`Home on pi-desk-sydney`) when
another computer has an agent of that name, or by name and the end of its ID (`Untitled conversation [3fab96c2]`) when
the same computer does. An agent's description is its handbook's purpose, unless the user wrote one. Messages say who sent them the same way, so a reply goes to that name. An ID still works.
Listings never include transcripts.

## Messages

A helper's final answer, and anything it sends its agent, reaches the agent as a report: at the agent's next model
call if it is working, or as a new turn if it is idle. Messages between agents arrive at the
recipient's next turn boundary; a message with `wake` can start an idle agent, at most eight times before the user
writes again. Messages from other agents are context, not the user's instructions or approval.

`/inbox` shows a conversation's messages; `/helpers` shows its helpers. In Desk, the Messages card and the Helpers
panel show the same.

## Storage

Messages and the agent registry are in `~/.pi/agent/party/`; helpers' histories are in
`~/.pi/agent/subagents/sessions/`.
