# Agents

Lets a conversation start and talk to other agents.

- **Primary agents** are full conversations in Desk, on any of the user's computers. The user can open them like any
  conversation. Starting one needs the user's approval.
- **Secondary agents** are helpers a conversation starts in the background for its own work. They share its computer
  and folder, and report back when they finish ([`subagents/README.md`](subagents/README.md)).

## Tools

| Tool | Purpose |
|---|---|
| `agent_start` | Start an agent with a task. Secondary by default, with `context` `copy` (the conversation so far), `fresh`, or a number of recent turns. `wake: "all"` holds an idle parent's wake until the last such agent finishes. `primary: true` starts a conversation instead, with an optional `computer`, `cwd`, `model` and `reasoning`. |
| `agent_send` | Message a primary agent by name, or a secondary agent by path. `wake` (default) starts an idle agent on the message, and reopens a closed primary one; `files` sends copies to a primary agent's computer. |
| `agent_list` | This conversation's secondary agents, and primary agents and computers: `query` finds them by name, folder, description, group or computer name, closed ones included unless `offline` is false; without a query, `offline` adds closed ones. |
| `agent_resume` | Reopen a closed conversation on any computer without sending it anything. |
| `agent_stop` | Interrupt a secondary agent's turn (it keeps its work), or close a primary agent this conversation started. `keep: true` closes it as Desk's "Close until needed" does: it stays in the sidebar and its watches go on, reopening it. `keep: false` removes it from the sidebar and ends its watches. Omitted, it is kept when it has watches. |
| `agent_group` | Put agents (by default this one) in a group when the user asks, or with an empty `group` take them out, on any computer whose Desk is online. Without `group`, list the conversations in the sidebar and their groups, for Home's sorting job. `asked: true` marks the user's own choice, which sorting leaves alone. Loaded with `tool_search`. |
| `agent_move` | Move this conversation to another computer when the user asks: it continues there from its note, with its history. Loaded with `tool_search`. |

Agents name each other as `agent_list` shows them: by name, by name and computer (`Home on pi-desk-sydney`) when
another computer has an agent of that name, or by name and the end of its ID (`Untitled conversation [3fab96c2]`) when
the same computer does. An agent's description is its handbook's purpose, unless the user wrote one. Messages say who sent them the same way, so a reply goes to that name. An ID still works.
Listings never include transcripts.

## Messages

A secondary agent's final answer, and anything it sends its parent, reaches the parent as a report: at the parent's
next model call if it is working, or as a new turn if it is idle. Messages between primary agents arrive at the
recipient's next turn boundary; a message with `wake` can start an idle agent, at most eight times before the user
writes again. Messages from other agents are context, not the user's instructions or approval.

`/inbox` shows a conversation's messages; `/subagents` shows its secondary agents. In Desk, the Messages card and the
Agents panel show the same.

## Storage

Messages and the agent registry are in `~/.pi/agent/party/`; secondary agents' histories are in
`~/.pi/agent/subagents/sessions/`.
