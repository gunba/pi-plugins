# One request tool for Desk

Desk uses one request tool by default for all built-in and plugin operations.
Chrome and MCP-server operations retain their own interfaces.

## Interface

Desk declares `codemode` instead of its individual operations. The name and native
raw-source grammar are retained for Codex Wire and existing histories. Claude sends
`{code: "..."}`; providers supporting the native grammar send JavaScript directly.

The request is an async JavaScript body in the existing QuickJS sandbox:

```js
const results = await Promise.all([
  tools.read({path: "config.json", description: "Read configuration"}),
  tools.bash({command: "git status --short", description: "Inspect changes"}),
]);
return {config: results[0], changes: results[1].error ?? results[1].output};
```

`await` orders dependent effects. `Promise.all` batches independent work. Loops,
conditions, `models.classify`, image generation and branch-local `store`/`load` are
native codemode facilities, not a second interpreter. Long writes can use template
literals or construct content from earlier reads without sending it back through
the model. Backticks and literal `${` still need escaping in template literals.

Each operation returns its native structured data when available, otherwise text.
Failures become `{error: string}` rather than rejecting and discarding independent
results. Check errors before dependent effects. A request that ends normally after
operations failed lists them after its output (name and error, at most five), so an
unchecked failure is not reported as success. Operations whose description is
missing or one word are listed the same way, since Jordan follows a turn by them.
A note an operation's result carries for the agent in `details.notice`, such as the
web search plugin's search-bias check, is listed after the output with the
operation's name and description, since a program returns only its data.
Script syntax/runtime errors still
fail the request; completed effects are never rolled back. Pending operations are
cancelled when the script ends. A terminal operation such as `agent_move` emits its
result and ends the script and agent turn before later effects.

An operation with no result after 5 minutes is stopped and returns `{error}`, so a
stalled connector, page or service call doesn't hold the turn until the user stops
it; the program carries on. A call that ignores the stop gets 5 more seconds to
report itself before the program moves on without it. Commands (`bash`,
`powershell`), `watch`, `ask_user`, `agent_start` and `helper_start` are exempt: commands have their
own wait, and these can wait for the user's approval or answer (a start request sent
after approval expires by itself). The program's own `timeout_ms` still applies.

Return an object or array containing only needed fields. Only explicit script output
reaches the model. The adapter removes the script status/time header and decodes a
single JSON output into `structuredContent`; other output remains text or content
blocks. Images remain attachments. Native truncation, spill paths and the output
budget's 40-line/3,000-byte excerpts remain in use.

### Operation data

- `read`, `edit`, `write`, and MCP resources retain their native data shapes. `bash` (Desk's, from
  pi-watch) keeps Pi's shape; a command still running after its `wait` gives `exit_code: null` and
  `running`, its watch's ID, and runs on in the background. Calls in `Promise.all` run at once.
- The agent, plan, `watch` and memory operations give programs the text the model
  reads when it calls them directly; their full records are only for Desk's screens.
  `agent_start` and `helper_start` give `{agent, id}`: the name or path to message it by,
  and the ID tools such as the arenas find its session file by. When Jordan declines an
  agent, `agent_start` gives `{declined: true, note}`, the note saying he declined.
- `ask_user` exposes its response, cancellation state and question details.
- `show` exposes its existing shown-file description.
- A started watch's text begins `Watching as w3`; `watch({stop: "w3"})` stops it.
- Web operations expose `{pages, failures}`. Scripts can select fields before any
  result reaches the model.
- `tool_search` returns `{loaded}` and still uses native search and activation.

Chrome and MCP-server operations retain their original schemas, result shapes and
rejection behavior. Any independently declared external tools remain declared.

## Saved tools

A program worth reusing is saved as `.pi/tools/NAME.js` in the folder it serves, or in
`~/.pi/agent/tools/` for every folder, and later programs call it as `tools.NAME(args)`:

```js
// Totals by category for one month of the ledger.
// args: {month: "YYYY-MM"}
const book = await tools.read({path: folder + "/ledger.xlsx"});
return totals(book, args.month);
```

- The leading comment lines describe it; an `args:` line gives its arguments. The
  body runs inside the calling program with `args`, `tools` and `folder` (the folder
  holding its `.pi`, or the shared folder), and its return value is the call's result.
- A program can call those of the conversation's folder and the folders above it,
  nearest first, then those of folders listed to the agent, then the shared ones. An
  operation's name can't be taken.
- Each compiles when first called, so one with an error fails only its own calls, as
  `{error}`. `ALL_TOOLS`, `searchTools` and `describeTool` include them.
- They are listed to the agent as tool output (pi-system-context), so the definition
  and the prompt cache stay unchanged; a codemode guideline says how to save one.
- They run with the conversation's permissions: every call they make is an ordinary
  operation call.

pi-watch's program watches (`watch({program, every})`) run programs between turns
through the `RUN_PROGRAM` event in `saved.ts`; pi-tools runs them as it runs a
codemode call, with the context pi-watch passes.

## Discovery, safety and presentation

The fixed definition states shared conventions once and includes compact signatures
only for the four core coding operations. `searchTools`, `describeTool` and
`describeNamespace` supply other contracts on demand. Native `tool_search` is also
callable from a request. Late MCP discovery is awaited before the sandbox snapshots
its tools. Discovery does not change the fixed definition.

Underlying operations stay registered and active under their original permissions.
Every actual call uses `ExtensionToolContext.executeTool`, preserving validation,
command protection, approval/UI services, cancellation, usage and nested call IDs.
Desk receives its existing nested operation events and displays separate diffs,
plan, agent, shown-file and watch cards. No new card implementation is introduced.
Children inherit the parent's interface and tool permissions; terminal parents
using the original interface keep it in their children.

A real-session test enforces a **3,584-byte** ceiling for the provider-neutral
definition, including Desk's description field, and checks that discovery leaves
the definition unchanged.

## Why not GraphQL or a list of operations?

A static document/list cannot express read → classify → conditionally edit without
adding references, conditions and loops. That would create another programming
language, execution engine and escaping convention. Codemode already has those
facilities, the guarded execution path, provider grammar support and Desk cards.
The change therefore subsumes ordinary calls into codemode, rather than making
codemode an operation inside a second orchestrator.

File and shell operations use this same entry point, not a separate direct-call
path. Write valid JavaScript with key:value pairs in object literals. Node globals
such as `process`, `require` and `Buffer` are unavailable in QuickJS; use `tools.bash`
to run Node or shell code.
