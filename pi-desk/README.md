# Pi Desk

See [Pi capabilities](CAPABILITIES.md) for plugin controls and integration limits.
Read [Security](SECURITY.md) before enabling remote access. An authorized browser can
run Pi tools with the host account's permissions; this is not a read-only viewer
or a sandbox.

A desktop and mobile client for Pi. The local host runs Pi's normal SDK and
extensions in session workers; browser connections do not own agent lifetimes.

**Move** requires the original computer to be online and release the conversation.
If it is offline, **Recover a copy** opens a separate conversation with a new ID.
A backup can lack recent work. The original may still be running. Extension
records (including plans, helper state and watches) are not restored. Neither
operation copies project files. Update the destination host before using these controls.

The shared website supports conversations, streaming, tool output, model
controls, questions and Work summaries. Sign into the same Google-owned
workspace on each computer and browser; enrolled computers appear automatically.
An encrypted outbound connection provides remote access without inbound PC
ports or a VPN. Saved-session resume, branch navigation,
forks, compaction, configuration, agent messages, plans and child-agent
controls are connected. The conversation footer shows model/thinking, context,
recorded usage and first-party Fast/allowance badges, with expanded settings
panels. Initial-context breakdowns, model accounts, MCP
connections and Chrome management are connected. Live tool output, patch diffs,
attachments, paged artifacts and host file previews/downloads are available.
The shared app combines sessions from several computers, with independent
connection states and account-wide access controls. Agents on those computers
can find and message each other over an encrypted channel. Unsent drafts stay in their
browser. An unavailable computer does not
block the others.
The included `/desk` command handles setup, staged updates, restart and optional
login-start using native Pi dialogs. Prepared runtimes pin the first-party
resources; updating the installed source does not replace live worker code.
Foreground/detached entry points remain available for development and recovery.
This is not an independently audited remote-access
product. See [installation and updates](UPDATING.md) for setup and platform checks.

## Getting started

Install this repository as a personal Pi package, restart Pi, and run
`/desk setup`. Then `/desk signin` connects this computer to the shared workspace
and `/desk open` opens it. Use `/desk` for management; see
[installation and updates](UPDATING.md) for migration and platform prerequisites.

## Conversation search

Agents can use [`conversation_search` and `conversation_read`](../pi-conversation-search/README.md)
to recall retained native histories, including secondary-agent work, through a
computer that keeps copies. The index combines full-text search with local CPU
embeddings; no embedding API key is needed. Search text follows the original
files' retention, not recovery copies' separate 30-day window. The guide covers
sharing, exclusions, coverage gaps, resource use, and the trust boundary.

## Models and accounts

Desk uses Pi's native providers, including Anthropic API keys and Claude Pro/Max
OAuth. In **Settings → Model accounts**, choose Anthropic and add a saved account.
Subscription sign-in opens the provider's page in your browser; paste its returned
authorization code into Settings. The computer running the agent does not need to
receive a localhost callback. Pi owns token exchange and refresh. Sign-in and
account selection do not send a message to the agent.

The compact model picker opens a searchable list grouped by provider. Its footer
shows the current account and opens account management. Accounts and
new-conversation defaults are per computer;
changing a model does not change those defaults. Each provider uses that
conversation's saved selection, or Pi credentials when no named account is pinned.

When a model has a direct upgrade, Desk moves conversations to it by itself
(`src/host/model-upgrade.ts`): the latest version of the same family from the same
provider, when it costs no more, takes as much context, answers as long and has the
conversation's reasoning level. So Opus 5.5 goes to Opus 5.6, but never to another family.
A conversation moves while it is idle and its prompt cache has expired, or after a
compaction, when the switch costs nothing; the conversation says so. Its reasoning level
stays, and a context budget saved for the older model goes along to one without its own.
New conversations and the computer's default move too. An older model picked by hand
stays in that conversation, and one made the default keeps every conversation on it. If
the provider refuses the newer model, Desk goes back to the older one and carries on.

Existing helpers keep their model and account. New children inherit the parent's
account selections unless their native branch already has a saved selection.
A child cannot use an encrypted Codex checkpoint with Claude; use a fresh child
or complete a context handoff before forking.

### Switching providers

A normal switch keeps the native history and lets Pi convert text, tool calls,
results and supported attachments. Provider-specific reasoning signatures,
encrypted reasoning and caches are not portable. Cross-provider switches ask for
confirmation and show the destination account. Changing a model during active
work stops that turn and continues with the new model; it does not replay tools.

A branch with an encrypted Codex checkpoint, which only Codex can read, switches
once the conversation and its queues are idle. The checkpoint is left out: the new
model gets the messages the checkpoint kept and those after it, and a note to
recall anything earlier with `conversation_search` and `conversation_read` on
this conversation. Nothing is summarised, so the switch is immediate and costs no
model call. The original native history, account pins and branch-local records
remain intact, and the destination stays idle until given new input. **History**
offers the alternative of branching before the checkpoint.

Claude subscription sign-in uses Pi's native OAuth with the pinned
[`@gotgenes/pi-anthropic-auth`](https://github.com/gotgenes/pi-anthropic-auth)
compatibility extension. Its OAuth request identity, billing-header system block
and prompt shaping apply through the configured native provider, including child
sessions and compaction requests. No Claude Code executable or wrapper is used;
API-key requests and other providers keep their native transport.

Gemini on a Google AI Ultra subscription runs two ways, each on its own allowance, and both are listed. Pi's own plan
sign-in (provider `google-ai-ultra`) draws on the allowance Google gives eligible third-party apps; the sign-in lasts
7 days, Google's notice beside its link says that plan requests fall under its Unpaid Services terms, and its gauge
shows Google's monthly readout. Google's Antigravity server (provider `antigravity-acp`,
[`pi-antigravity`](../pi-antigravity/README.md)) draws on Antigravity's own allowance, shown as its 5-hour and
weekly windows. Sign in to each per computer from **Model accounts**. Their models are listed in place of the same
models on a Gemini API key.

Claude uses Pi's native thinking levels, tools and model request handling, and
compacts the way Claude Code does (`pi-compaction-context`). Codex Fast/Ultrafast, Wire transport and encrypted compaction remain
Codex-specific. Claude startup does not activate Codex Wire; Wire activates when
a Codex model or child needs it. Recorded token, cache and cost totals work across models, but are
not a subscription balance; Claude's remaining subscription allowance is not
provided by this integration. `/anthropic-auth:status` provides the extension's
account diagnostics on explicit request.

Remote sign-in, model switching and handoff failure/cancellation have offline
regression checks. The packaged Claude extension is checked with native sessions
and mocked responses: tool-name round trips, stable cached prefixes, named-account
inheritance, child-provider shaping and prose compaction. Codex handoff requests
disable tool selection and retain the provider's stop reason when a summary fails.
Live Claude authorization, refresh and inference still need
account-owner acceptance before claiming end-to-end support.

Image generation and editing use native codemode with
[`pi-openai-images`](../pi-openai-images/README.md): GPT Image 2.5 Sunburst and Flare,
through an OpenAI API key or the legacy ChatGPT Codex image service. The newer
OpenAI **Sign in with ChatGPT** preview does not authorize image generation;
unsupported credentials are not silently replaced with another billing method.
Generated images appear in tool results. Reported token costs are API-equivalent
estimates, not a ChatGPT subscription balance.

Each named conversation has a banner picture behind its sidebar row and its top
bar, drawn by the computer it runs on (`src/host/pictures.ts`) with that
computer's ChatGPT Codex sign-in and no other: a ChatGPT text model chooses a
subject unlike the other conversations' pictures, GPT Image 2.5 Flare draws it,
and it is drawn again when the conversation is renamed. Conversation settings
has **Draw a new one**. A computer without that sign-in draws none.

## Home

Home is Jordan's tasks and live work on one page. A
persistent conversation runs on the workspace server, keeps the
tasks in a Markdown file (`~/.pi/agent/home/tasks.md`), answers the
composer and keeps that file organised as Jordan's page, which Home shows in
columns, with [the agents that wait for him and those at work](#inbox) at the right. Agents add work for Jordan by messaging it.

Compact replies sit
above the composer, with attachments and dictation; History opens the complete
native Pi conversation and its approvals. Jordan can also [talk with it](HOME.md#voice-calls). The header shows the last run's cost.

Home uses Pi's normal tools for watches, Gmail, browser work, web research and
agent messaging, and runs Jordan's scheduled jobs. See [Home](HOME.md).

## Inbox

The **Agents** panel on Home lists the agents that wait for Jordan, on every computer, and what the others are doing. The
count on the Home button is how many wait. On a phone the list is a page of its own, behind the button beside Home and
behind **need you** in Home's top bar. The sidebar's group filter applies to it.

- First those that need him: questions, which a row's buttons answer when they are yes or no or two or three short choices;
  answers that ask for something, with the sentence that does in bold; errors and refused sign-ins.
- Then those that finished, each with what it said as its turn ended.
- Then those at work: what each is doing now, in the words of its latest call, or what it waits for, and the step of its plan.
- Behind one line, those snoozed and those that wait for a time or a watch.

Pressing a row opens the agent's conversation over Home, beside the list: everything works there as on its own page.
**Next** goes on to the next agent that waits, the arrows make it the whole page, and Esc closes it. On a phone it opens as
a page that Back returns from.

A row leaves the list once Jordan has looked at the conversation, replied, ticked it off or snoozed it; a question stays
until it is answered, ticked off or snoozed. Ticks and Snooze change only the
list: the conversation stays open and its watches go on. Snoozed, a row comes back at its time, or earlier with a new
question or error. Pressed for a computer that is off, they are kept in the browser until it is back.

Alt+I goes to Home and, there, opens the next agent that waits. Keys on Home while nothing is being typed, or with Alt in a
message box: J next, K previous, R reply, E tick off, S snooze, O the whole page, Z undo.

An answer is for Jordan when it follows a message of his, goes on with work it had called unfinished, asks him for
something, fails, or leaves nothing that would wake the agent; what a standing watch or another agent wakes it for isn't.
What an answer lists under **Needs you** is what it asks for (pi-system-context, Messages to Jordan), and what stands under
**Next** is only offered. Otherwise whether it asks for something goes by its wording. With `{"classifier": true}` in `inbox.json` in Desk's data folder a
classifier, TypeSafe's Jev, judges that and picks the sentence: of 112 answers that asked, it found 99 and the wording
64. It is sent up to 1,600 characters of each answer, so it is off unless chosen on that computer.

## Dashboards

The second button beside Home lists the web pages that agents serve on Jordan's computers, such as benchmark results, with
what each shows and whether it runs. The chosen one opens beside the list. **Stop** keeps one stopped; **Start** keeps it
running, also after the computer restarts. When one keeps ending by itself, the page shows its last output. The
header opens the conversation that set it up, opens the page in a tab, or takes it off the list. Home's top bar
has them too: a press opens one. Those that are stopped, or on a computer that is offline, are dimmed there.

Each has a picture, which its computer draws from its name and what it shows, as it does a group's icon. Press the one
beside an open dashboard's name for a new one.

A dashboard is served on its own computer only (127.0.0.1). A browser there opens it directly; on a phone or another
computer Desk passes its page's requests over the encrypted connection to that computer. Agents add them with the `dashboard` tool. See
[Dashboards](../pi-dashboards/README.md).

## Development

Requires Node 22.19 or later. Native account storage also needs the protected-cache
dependency and the platform facilities described in [installation](UPDATING.md).

```sh
npm install --ignore-scripts
npm rebuild keytar
npm run typecheck
npm run build
node dist/host/cli.js doctor
node dist/host/cli.js inspect /path/to/project
node dist/host/cli.js serve --cwd /path/to/project
```

`inspect` loads the normal installed Pi resources into an ephemeral session,
reports extensions, tools and commands, then shuts down. It does not request
model inference. Run it against a trusted project to include project resources.

`npm run bench` (after `npm run build`) measures what does not depend on the
machine: the bytes a browser receives on a seeded two-minute workload over the
local stream, the relay and compact patches; the client bundle's size; and the
search store's expiry and last-scan work against one full read of its passages.
CI runs it with `--check` against `bench/baseline.json` and fails when a metric
is worse than the baseline allows. After an intended change, `--update` writes
the new baseline; commit it with the change.

`serve` listens on `127.0.0.1:8910`. Use `open --local` for a local recovery link.
Use `--port` to select another port and `--data-dir` for isolated development
state. This command runs in the foreground; `start` detaches instead.

For shared desktop/phone access, sign in with `signin --workspace URL` on each
host. See [remote access](RELAY.md). The app groups sessions
by computer and routes controls to their owner; no per-computer app switch is
required. Desk owns SDK sessions, not live terminal displays. An existing terminal
session must release its writer before Desk can resume it.

Stop development hosts before rebuilding their executable output. For a
client-only build, use `npx vite build --outDir dist/client`; Vite's default
output directory would replace the host build as well.

**Resume conversation** opens a searchable picker. Choose a computer, then its
current project, another folder or all projects. Settings provides branch,
fork, compaction, name and pin controls. **Rewind** changes which branch agents can find
with `conversation_search` and `conversation_read`, even with a saved reference. You can
still select another branch yourself. **Close** is in the conversation header,
including during startup. Its confirmation identifies the worker and outstanding
work. Closing stops that worker and removes the session from the workspace;
its native history remains available in **Resume conversation**. The sidebar
lists open sessions, including interrupted sessions awaiting an explicit Resume,
not every previously opened conversation. Pinned ones come first, then each group's together
in the order of the group icons, those in no group last. Within a group, those the user
has written the most messages in (`SessionView.written`) lead, so the main conversations
keep their places. Each computer counts them in the conversations' files, reading only what
was added since the last count. A conversation the user hasn't written in or opened for
two weeks, and that has finished nothing for them since, leaves the sidebar by itself, as
if closed and removed (`unused` in `host/sleep.ts`); it stays in **Resume conversation**.
What agents do in it doesn't count, though a message that reopens it lists it for two more
weeks. Pinned conversations, those with an open question and those waiting for a watch or
a time stay. Native Pi
messages still queued for delivery are discarded; unresolved host admissions
remain available for review. A host restart restores
session references and marks interrupted sessions; it does not replay browser
prompts. An interrupted session can be resumed or closed; its composer is unavailable
until Pi starts again. A conversation whose agent was working when the computer
or Desk stopped (the catalog records `working`) is reopened by itself, and its agent
is told to check where its work stands before carrying on. That happens once for a
turn: `resumedAt` stays saved until the continued turn has run to its end, so a
second stop during it leaves the conversation interrupted. A message from another agent with `wake` reopens a closed
conversation, which then starts on it; other messages wait until it runs again.

**Groups** gather conversations about the same work, whichever computers they run on. The user makes them, with the **+** beside
their buttons above **New chat** or in **Settings → General → Group**. A pressed button lists only that group's conversations, none
of them folded away, closed ones last, starting with the computer its main one is on; pressed again, all of them. A dot on a button says that something in that group needs the user.

Conversations join and leave by themselves: each agent reads which groups there are and uses `agent_group` as its work fits, but
can't make one. A conversation started while a group is chosen joins it, as does an agent started by one in the group, and one
that moves to another computer stays in its group. What the user chose himself, in Settings or by asking an agent
(`SessionView.groupChosen`), agents leave alone.

A group is a file, `groups/<name>.md` in Pi's agent folder: its name as a heading, then the handbook its agents share. Desk
mirrors it between computers with AGENTS.md. Each conversation keeps the name of its group (`SessionView.group`); deleting the
group from its handbook takes them out of it.

The button's icon is drawn from the group's name and its agents' names, as banners are (`host/pictures.ts`), the first time a browser asks
for it; until then, or without a ChatGPT sign-in, the button shows the name's first letter. While a group is chosen, its book
button opens the group's handbook, which every agent in the group reads
([`pi-handbook`](../pi-handbook/README.md#group-handbooks)), and can have a new icon drawn. Pointing at a row's name
shows what its own handbook says it is for.

**Waiting and scheduled work** use the single `watch` tool. “Wake” describes starting a turn with an event, or reopening a kept conversation so its watch can deliver one; it is not another scheduler. `agent_send` has a `wake` delivery option, not a timer. See [watch versus wake](../pi-watch/README.md#watch-versus-wake) for one-off, polling, classifier-filtered, and recurring work.

**Learn mode** is a per-conversation switch in the header and Conversation settings.
It explains a useful concept behind recent work, rather than narrating the tool
calls. Explanations use the conversation's model in separate, tool-free requests,
at most once every 90 seconds when there is new activity. Only a bounded copy of
public messages and tool activity is sent; thinking blocks are excluded. The
setting and notes survive reopening. Notes appear in the transcript but never
enter the working agent's model context or compaction summaries. Turning the
switch off cancels pending explanations. Each note shows its API-price cost,
which also contributes to conversation spend.

### Settings

Use the gear in a conversation to change its model, reasoning, pin, banner or helper limit. **Context** has the budget and compaction controls. **Activity** shows spending, tools, notices, operations and saved drafts. Click the conversation name in the panel to choose another conversation without leaving the current chat. **Settings → Conversations** opens the same list.

The sidebar’s **Settings** opens a searchable directory. On a phone, tap a page and use Back to return to the list.

- **Appearance** sets the theme, font and how to show tool use on this device. **Notifications** also applies only to this device.
- **Computers & updates** manages the workspace’s computers. **Browser access** manages signed-in browsers.
- Choose a computer on **Model accounts**, **API services**, **Dictation**, **Chrome & MCP**, **Sync & cache** or **Efficiency**. **Watches** lists all computers’ watches together, with whether each has triggered, including those that ended in the last 7 days.
- **Model accounts** manages provider logins and keys, including TypeSafe. Use **API services** for Parallel web search and **Dictation** for ElevenLabs. The commands `/settings web-search` and `/settings dictation` open those pages.

**API services → Model calls** chooses the model and effort that programs' `ask_model` calls use on that computer, the API key they are billed to and a daily spending limit. Choosing lists every provider that takes API keys and, for the chosen one, its models cheapest first, with their prices per million input and output tokens; the key is kept for the same provider when it isn't re-entered. See [pi-model-calls](../pi-model-calls/README.md).

**Service usage** on that page shows requests, estimated USD, and requests whose cost is unknown, per computer. Parallel's costs come from its responses; classifier and image costs come from native usage in new Desk workers and SDK children; `ask_model` calls are recorded under their provider. ElevenLabs estimates use full audio duration and editable hourly rates. Earlier or external usage is not reconstructed, and estimates are not provider invoices. Codemode model-service costs are already part of conversation totals; background classifier calls may appear only in this table. See [service accounting](../pi-service-usage/README.md) for coverage and storage.

**Name** in New conversation is optional; without one, a conversation is named from its first message. It can be renamed later from the sidebar or its title.

**Project folder** opens the same folder browser in New conversation and Resume.
It browses the selected computer, with breadcrumbs, parent/home navigation,
name filtering, hidden-folder controls and optional direct path entry. Recent
projects come from native session headers, cached Pi metadata and Desk references,
without loading transcripts or starting Pi. Locations include home, the default
project and local Windows drives or the Linux filesystem root. Drive discovery
runs separately so a slow Windows query does not block folders or projects.
Folder rows are paged; only the selected computer is queried.

Closing or suspending a browser does not stop a worker: questions, children,
and goal continuation remain with the owning computer. Stop the session
or host to stop its active work.

Computer labels describe this browser's link: Connecting, Connected,
Reconnecting or App paused. A hidden tab disconnects intentionally; returning
re-establishes the authenticated channel. This is not a report that the PC
stopped. Settings shows the separate last host heartbeat and unexpected
connection interruptions (time and close code, not message contents). A stale
directory report cannot enable commands or extend an authorization lease.

Explicitly resuming a saved session also loads its native plugin state:

- Queued child work and unfinished child deliveries can run again. The
  subagents plugin uses at-least-once recovery; inspect history after a crash
  before resuming work with external effects.
- Restored goals are disarmed and need their own **Resume** action.

Stopping does not delete pending child inbox entries.
Desk retains unresolved browser input for review, but does not replay it or
unfinished controls after a worker or host restart.
Shutdown cancels native work and questions, then joins pending startup,
transitions and native cleanup before releasing the writer;
overlapping stop requests wait for the same cleanup.

The composer uses native model and thinking selectors. Its star action saves the
selected model as this computer's default; ordinary selections only change the
current session. The footer shows context and the same recorded-usage reducer
as the first-party terminal footer. Unreported context or usage stays
unknown. Usage includes recorded child charges once; cost is not a subscription
bill. Structured view badges expose the owning plugin's settings without parsing
terminal strings: Fast is a preference, not a guarantee that the provider used
priority processing, and allowance is passively reported rather than polled.
The mobile footer starts collapsed; expand it for usage, status and settings.

The picker searches title/opening-text previews and host paths, not complete
conversation text. Named-only filtering and recent-first ordering follow Pi's
session metadata. Rows are virtualized; bounded pages load as you scroll. Only
the selected computer and scope are queried. Refresh rechecks files; changed
results invalidate older page positions rather than mixing catalogue versions.

The host uses Pi's public `SessionManager.list`/`listAll` APIs in an isolated
listing thread, with progress and cancellation. The first response returns
cached results immediately, including while a cold scan is still running.
Recent completed scans are reused. At most two listing threads run per host,
each with a 512 MiB JavaScript heap budget; failures leave cached previews
available and ask you to narrow the project selection.

A private, rebuildable metadata index (`history.sqlite` in the data directory)
stores bounded previews, not complete messages or another authoritative
conversation record. Discovery includes the configured session store and
directories used by Desk's saved session references. Browsing does not start
agent sessions or load extensions. Indexing failures are shown in the picker.
Pi skips unreadable records and files. A completed listing replaces that scope's
cached membership; an interrupted or failed listing retains its cached previews.
With the host stopped, deleting this index and its SQLite sidecars only forces
a rebuild; it does not delete native sessions.

### Starting and stopping

For a managed installation, use `/desk` or its stable launcher from
[installation and updates](UPDATING.md). The commands below describe the direct
development/standalone CLI. From a built checkout, use `node dist/host/cli.js`
in place of `pi-desk`:

```sh
pi-desk signin --workspace https://desk.example.com --name "My computer"
pi-desk start --cwd /path/to/project
pi-desk open
pi-desk status
pi-desk stop
```

`signin` shows an approval link to open in any browser and approve with the owner's Google account, then saves this
computer's workspace. It does not force the account picker unless a different
account was selected. `open`
starts the host if needed and opens the shared website, where each browser signs
in independently. `--local` instead creates a short-lived loopback recovery
link; it is not part of routine onboarding. `--print` displays the URL rather
than launching a browser. Keep local recovery links private.

`start` creates a detached Node process with redirected input/output, not a
terminal session or system service. It uses the same Node executable and
inherits the launching environment, including tool paths and Pi configuration.
A repeated start reuses the running host; its startup options are not changed.
Stop before changing those options. Pass `--data-dir` consistently when managing
an alternate instance. Its working directory, agent directory, session directory
and relay settings are reported by `status`, not inferred from the new shell.

On Windows, the direct Node entry point also avoids depending on a PowerShell
command shim:

```powershell
$desk = "$HOME\apps\pi-desk\dist\host\cli.js"
node $desk start --cwd "C:\Projects"
node $desk open
node $desk status
node $desk stop
```

These are user processes. No service registration, firewall rule or elevation
is required. Native Pi retains its configured command shell. Organizational
execution/network policy still applies. Login-start integration is separate;
the computer must remain awake and the account logged in.

`stop` asks the authenticated local host to shut down its workers and waits for
their process exits. It does not kill a saved PID, replay interrupted work or
delete native history. Long shutdowns report that they are still in progress;
no automatic force-kill occurs. A later start restores saved references without
automatically starting workers.

The private data directory contains `host.json`, an incarnation-specific
runtime record, and `host.log`. The record includes a temporary control secret
and is removed after shutdown; it is not a portable configuration file.
Persistent browser/provider credentials are not used for process management.
Management routes are loopback-only and are not forwarded through the relay.
The log rotates to `host.log.1` on startup when it exceeds 8 MiB.

`doctor` reports the app/API versions, Node executable/version, platform,
installed and pinned SDK, selected directories and running host version/status.
Its JSON `checks` include the built app files, directory access, host API,
optional login-start and outbound relay state. Exit status 1 means a check
failed. An offline/connecting relay fails the remote-access check even when the
local host is healthy; `status` remains useful for checking the local process.
A stopped host is a warning, not a broken installation.

Doctor does not start workers, load project extensions, send model requests or
test provider credentials. Use the app's resource inventory after explicitly
starting a session. It does not print runtime secrets or saved environment
values. A malformed runtime record produces a generic recovery message, not a
JSON excerpt.

Native host startup rejects an incomplete app distribution. Build the app,
native host, account service and broker together, then deploy their separate
artifacts. An occupied lock with no responding management
endpoint is reported as unavailable rather than treated as permission to kill
a process. An older foreground host must be stopped before upgrading.

Stop hosts before replacing their installed executable files. Keep native
session files, the Pi agent directory and the Desk data directory when changing
or removing the app package. See the [update and removal guide](UPDATING.md).

The app and each computer negotiate one application API revision, independently
of encrypted transport framing. Incompatible clients cannot admit session
commands or consume a local recovery invitation. That computer shows **Update required**;
the other computers remain usable. A server mismatch opens an update screen,
not another sign-in requirement. Reload after updating; enrolments, drafts and uncertain
delivery receipts remain on the device. Settings shows app/host versions.

### Start at login

Configure the optional integration with the host's usual startup options:

```sh
pi-desk login install --cwd /path/to/project
pi-desk login status
```

The host reads its saved account configuration; no registration secret or
relay argument is needed. Use the same `--data-dir` on every command
when selecting a non-default instance. Installing enables future login-start
without starting the host immediately; a host that runs carries on until its next
start. `start`, `open` and updates then use that service or task; `stop` waits for
its host and launcher to finish.

Linux uses a `systemd --user` service. Windows uses a current-user logon task
with an interactive limited token, which runs the launcher under a console that
has no window (`conhost.exe --headless`, Windows 10 1809 or later): there is
nothing on the desktop to close. A task installed by an earlier release, whose
hidden PowerShell window Windows Terminal shows, is changed over when the host
next starts and takes effect the next time the task runs. It does not
store a Windows password or request elevation. The account must be logged in,
and the PC awake. No wake timer, linger setting or system-wide power setting is
changed. If policy prevents registration, ordinary `start`/`serve` are still
available after a failed installation has been cleaned up.

The private `login.json` records the Node/app paths, host options and selected
environment values. Defaults include PATH, locale, proxy/certificate variables,
the session-directory override and a small set of Pi process
settings. It does not copy the entire shell environment or current Pi session
markers or account-service configuration/signing secrets. Ordinary provider authentication still comes from the Pi agent
directory and inherited OS environment.

For another required variable, name it explicitly:

```sh
pi-desk login install --cwd /path/to/project --env OPENAI_API_KEY
```

This saves its current value privately; it is not a reference that refreshes
from future shells. Prefer Pi's existing credential store when appropriate.
Status reports saved variable **names**, not values. Keep `login.json` private
and do not copy it between computers.

To change startup options, Node/app paths or captured values, remove and
reinstall the integration:

```sh
pi-desk login remove
```

Removal stops that host, disables/unregisters its owned service/task, and removes
only the private startup configuration. Native sessions, provider credentials,
Desk account/local recovery records and referenced attachments remain. The installer refuses
to overwrite or delete a foreign service/task with the same name.

Startup failures appear in `doctor`, service/task status, `host.log` and, when
available, `login-error.txt`. On Linux the service starts the host again 10
seconds after a crash or kill, including one by `systemd-oomd`, at most five
times in five minutes; a clean exit or `systemctl stop` is left alone. The
service, commands included, may use 75% of memory and 4 GB of swap; at that
limit the kernel kills the process with the highest OOM score and Desk carries
on. Watch commands raise their score to 800, and so do `bash` commands when
`shellCommandPrefix` in Pi's settings does, so the command that ran away is the
one killed rather than Desk or the desktop. On Linux, Desk's host and conversations run
as `pi-desk`, a link to Node in Desk's data folder, because CachyOS's `ananicy-cpp` keeps
every process named `node` at the lowest priority; commands run at a lower one than Desk
(nice 10, by pi-watch's runner, which runs as `pi-watch` for the same reason). Each release rewrites an installed unit that an earlier one wrote differently. The
Windows logon task does not restart a host that exits. There is no forced
process-tree termination. A restart restores references, not active workers or
tool requests.

Managed users can instead use `/desk login`. Installing leaves the running host
alone; for a removal, its detached controller performs the stop/change/start
sequence after confirmation. It does not apply an unrelated staged update or
resume conversations.

The user-service flow is exercised on Linux. Native Windows registration,
window behavior and shutdown still require the platform check. The Windows
implementation uses the documented [task principal](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal)
and [task settings](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset)
APIs. Linux shutdown uses [systemd's process and signal controls](https://man7.org/linux/man-pages/man5/systemd.kill.5.html).

### Session content

The conversation's **Agents** bar opens a dedicated pane beside the chat on a
wide screen, or a full-height sheet on a phone. It offers live state/activity,
a searchable virtualized agent list, and the selected agent's paged transcript:
assistant text/thinking, tool cards, images and complete-output links. Finished
agents remain available through **Include finished**. A new active collection
can open the desktop pane when no other panel or text editor is in use.

Pending steering and follow-ups remain visible above the composer. Steering sent
while some is already waiting joins it as one message, its texts a paragraph
apart, so it is edited, cancelled and delivered as one. **Stop**
interrupts the current reply and starts the next native turn when steering is
waiting; it does not invent another prompt when that queue is empty.

**Steer** updates a running direct child; **Queue** accepts a native follow-up.
An idle continuable child offers **Send** to wake it. The owning subagent runtime
enforces direct-parent messaging and ancestor interruption, just as the terminal
tools do. Stop targets that agent's current work, not every descendant; queued
tasks remain saved. `/helpers` manages launches and model permissions, and
`/helpers <id>` opens that helper's pane. The terminal dashboard is unchanged.

A conversation runs at most **32 helpers at once** by default, theirs included. Change
**Helpers at once** in **Conversation settings → General**. The setting is saved in that conversation's native history and applies
immediately, including to descendants. Raising it releases queued work; lowering
it does not stop running helpers. Opening and cleanup use slots too. Separate
conversations have separate limits. Older conversations need the updated
extension loaded before the control appears.

Drafts are separate for each agent on this browser. Inline sends wait for native
controller admission. Uncertain replies retain the draft and exact request ID:
**Check delivery** asks for that same result, not another message. A new send
requires confirmation; reconnect never sends automatically. Each view has its
own action lock, so a launch dialog does not block another agent's controls.

**Home** shows Jordan's tasks and live work on one page. It includes
conversations waiting for answers or approvals, working agents and blocked
plans. There is no separate task list: Jordan changes the tasks file on the page
himself, or asks Home's conversation, which keeps it. Its model is chosen under **History**.

The workspace server keeps Home. Remote live-work snapshots are sent when their status changes, not on token
deltas; disconnected computers are labelled as last-known state.

Chat and detail views render GitHub-flavoured Markdown tables. Transcript errors
appear at their recorded time rather than accumulating in a global banner.

History uses the already-owned Pi managers, not filesystem paths supplied by
the browser or another conversation store. Earlier pages stay bounded; Latest returns
to live output. Parent and child streams use separate channels.
Individual inline assets currently have a 16 MiB limit and a bounded worker
cache. Oversized-output handling is still being expanded; the interface marks
previews that cannot offer the complete asset. Native output artifacts are
read separately and do not have this inline-asset limit.
Artifact searches use the shared streaming store; large sources and matching
lines do not need to fit in a worker's JavaScript heap.

Expired asset, file and artifact references are rebuilt from their original
message on the host. Requests include the parent or child transcript identity;
they never supply a replacement filesystem path. Recovery keeps cache limits
and file-version checks intact.

The browser shares concurrent requests for the same output and limits inline
asset transfers to two at a time. Images outside the reading area release their
blobs while keeping their layout space. Repeated output opens and file downloads
reuse their loaded data; leaving their conversation or viewer releases it.
Failed image loads have a retry control.

Initial-context cards project their existing native entries and stay out of
model context. Only explicit display projections reach the browser; generic SDK
event notifications carry event names, not private extension records or provider
checkpoint data. Rich controls can call registered extension commands through
Pi's normal interactive command path. Child scopes cannot dispatch a parent's
commands.

### Dialogs and navigation

Dialogs keep keyboard focus inside and return it when closed. Escape and browser
Back dismiss the top surface; nested questions do not also close their underlying
panel. Back from a detailed settings or Work view returns to its parent panel.
Desktop inspectors leave the conversation usable beside them; narrow windows
use modal sheets.

Closing a question with Back, Escape or its close button only hides it. Pi keeps
waiting, and **Answer** reopens it with the draft intact. **Cancel** explicitly
cancels the request. Questions identify their computer and conversation; input
errors appear inside the form. Draft answers stay in memory and are scoped to
their conversation and question. Long questions scroll while their answer actions
stay visible within the viewport. A question with several answers has tick boxes,
and **Select all** when it lists three options or more.

The option an agent recommends is marked and already selected. **Add a note** says
something about a choice. Several questions asked together stand one below the other:
Enter goes to the next and, from the last, to **Send**; Ctrl+Enter sends from anywhere.
Some can stay open, and the button says how many are answered (**Send 2 of 3**).

A question an agent asks without waiting (`ask_user` with `wait: false`) appears the
same way, but the agent keeps working: the sidebar shows "Question" beside its
activity, and a question mark for its dot, in the needs-input colour, rather than
"Needs input", and the composer and settings stay available. Stopping or interrupting
the agent leaves it open. Nor does it keep the conversation from sleeping: closed in the
sidebar, by the user or to sleep while it waits on watches, the conversation keeps the
question on screen, in the sidebar and on Home, and answering it reopens the
conversation and gives the agent the answer. Removing the conversation cancels it.

For more than a list, an agent can show a page in Work with its own controls. The page
remembers what was done on it, on every device, and shows the answer it would give below
it; **Send** sends that text to the agent as the user's message. The page works while the
conversation is open: open one that is closed or asleep first. Agents write these as
HTML files ([pi-show](../pi-show/README.md#pages-jordan-can-use)).

Type `/` to browse the worker’s installed Pi commands, loaded extension commands,
templates and skills. Arrow keys select a match, Tab completes it and Escape
hides the list. Arguments remain intact, for example `/fast ultrafast`.

Browser handlers open the relevant native controls or Settings. `/name [name]`
and its `/rename` alias rename the conversation; `/fork <entry-id> [at|before]`
chooses a branch, and `/clone` forks the current leaf. `/model [provider/model]`
and `/thinking [level]` select the current conversation’s model and reasoning.
`/export [path]` writes HTML, or JSONL when the path ends in `.jsonl`; its saved
path appears in control history. `/import <path>` opens a native JSONL import.
`/copy`, `/session` and `/changelog` use native session reads. `/help` shows the
complete inventory and capability gaps. `/quit` closes only this conversation.

There is no separate supported-command catalog. Native built-in names take
precedence; qualified extension aliases remain available. Terminal selectors
and upload/report consent flows without a Desk bridge remain listed with an
explanation. Recognized built-ins cannot silently become model prompts. Literal
file paths remain messages, not commands.

### Opening context

The context icon beside conversation settings, or Conversation settings → Context → Opening context,
opens a lazy inspector of Pi’s system prompt, instruction files, skills and
native tool loadout. Choices are stored on the native session branch and applied
by Desk’s SDK resource loader; they survive resume and forks. They do not delete
installed resources or remove content already read into history. A terminal
resume uses that terminal’s configured resource loader.

Tool selection controls native declarations, not permissions. Codemode and
deferred catalogs may still call undeclared tools. Their availability is shown
separately. The prompt-size estimate uses characters / 4, including direct tool
schemas; it is not a provider token measurement.

Instruction files have a separate editor. Saving changes the loaded file on its
computer, with a version check against concurrent disk changes. Managed runtime
files are read-only. Other sessions pick up file changes on resource reload;
conversation-only exclusions do not change the files.

Changing the selected model, reasoning, opening context, Fast mode or context
budget stops an active turn, applies the change, and sends Continue once.
Native queued messages and images stay in the same session. Idle conversations
stay idle; setting the default only changes preferences for new conversations.
Pending questions, sign-in and compaction must finish first. This interrupt
behavior is declared by owned setting actions, not imposed on third-party actions.

Registered slash commands acknowledge dispatch without waiting for interactive
input to finish. Questions and command execution remain owned by the host.

Close-session, remove-computer and uncertain-delivery decisions use the same
dialogs, with an explicit target and Cancel/Back behavior. A conversation change
cancels an open decision. Dismissing an uncertain resend keeps its receipt and
draft; a new delivery requires an explicit choice.

Plugin actions acknowledge admission without keeping a request open while you
answer a form. Their views show pending work and disable repeated actions, even
when the plugin updates its display or the browser reconnects. Execution failures
appear in the originating view and Activity. Admission is not completion, and
the app does not replay an action after a worker restart.

Compaction, branch changes, forks, resource reloads, model changes, stop and close
also acknowledge admission separately from completion. Progress stays on the
host; **Conversation settings → Activity → Recent operations** shows the latest 16 outcomes. Duplicate
receipts do not start another operation in the same worker. Failed or interrupted
operations are not retried automatically. After a lost connection, check this
history and the native conversation before repeating a control.

Close is bound to the worker activation, not a not-yet-created or changing
presentation generation. It uses private parent/worker lifecycle IPC and waits
for process exit, so a startup close cannot be mistaken for a stale UI command.

Unfinished operations become unconfirmed after a worker or host failure. Only
small control-operation metadata is saved. Pending message admission is separate
and retains unresolved input for review. A failed worker cannot leave a live
question in the browser.

Pi editor suggestions, including **Fork & edit**, appear as an offered draft.
**Use draft** fills this device's composer; replacing existing unsent text needs
confirmation. A plugin or another device cannot silently replace that draft.

### Tools and captured output

Tool arguments and progress update while Pi runs. Partial tool output is limited
to its latest 4,000 characters, updated at most ten times per second per tool.
Tools without progress callbacks still show their running state. Native saved
results replace temporary progress cards. Process handles and exit codes come
from the tool result; a process reported as running is labelled as a snapshot,
not presented as still running forever.

Patch results show file-level additions, removals and changes, with copy controls
and links for longer diffs. Previews show up to 32 changed files and 400 lines /
12,000 characters per diff. Larger change lists have a complete-details link
within the inline-asset limit. Code blocks also have copy controls.

Complete-output links open a paged viewer backed by `pi-output-budget`'s existing
immutable artifact store. Next/previous, character offsets, case-sensitive line
search and page copying work locally and through the encrypted relay. Offsets
count UTF-16 characters. Only artifacts
observed in that worker's transcript projection can be opened; opening an old
message refreshes its reference. Reconnect does not download artifact bodies.
Native integrity checks and maintenance ownership remain in the output plugin.

### Reading conversations

Root and child transcripts use bounded native pages with Older, Newer and
Latest controls. A measured viewport renders nearby messages rather than the
whole history. Scrolling away from live output keeps that reading window in
place while new work arrives. Sending a prompt returns the root view to Latest.

The browser saves reading anchors and measured row sizes, for up to 64 views, and
the list of conversations as it last had it (names, folders, models and states),
which the next visit shows while it connects; never conversation contents. Root positions survive switching conversations,
reloads and reconnections. If a saved position is absent from the active branch,
the view returns to Latest. Child handles belong to their owning activation;
reopening a replaced child source starts a fresh view.

Pages contain up to 40 saved messages with a serialized-size budget, plus current
live state. Recent caches retain at most 80 messages per source and use a shared
count/size budget across conversations. Long-message previews share a
32,000-character allowance, including up to 8,000 characters of thinking;
complete text remains available separately when it fits the asset limit.
Streamed text beyond that preview is not repeatedly transmitted.

Viewport measurement uses [TanStack Virtual](https://tanstack.com/virtual/latest/docs/api/virtualizer),
pinned and bundled into the client. It is not a host or terminal dependency.

### Comments on a reply

Select words in a reply and press **Comment** to write one on them; on a phone the button
stands above the message box. Enter or a press elsewhere keeps it, Escape leaves it.
Comments on any number of replies wait above the message box, where a press changes one and
× removes it, and their words stay marked. They go with the next message, each under the
words it is about; a few words are quoted with their sentence. They can be sent without
any other text, but wait when the message is a command. Like a draft, they stay in this
browser until sent. Home's conversation takes them too.

### Files

Markdown file links, local images, patch paths and supported tool path fields
open in the associated application on the file's computer. In replies, an
absolute path alone in backticks is a link too: a drive or home path as written,
and another POSIX path when its first folder exists, so routes such as
`/api/state` stay code. A link to another agent, `[Name](<agent:Name>)`, opens its
conversation, or Resume with its name when it is no longer in the list. A link to a folder opens it in the file manager of its
own computer; it cannot be downloaded. The link's tooltip
names that destination. Hover or keyboard-focus a link to reveal its folder,
download a copy here, or open Preview. On phones, tapping a link opens Preview,
which can download it. Relative paths use that conversation's native working
directory, including child conversations. Encoded filenames, file URLs and
`#L123` line references are supported. Submitted attachments show their original
names. These are display projections; native messages and model input do not
change.

Preview resolves the link on its host and shows the actual path, size and type.
UTF-8 text uses 32,000-byte pages with line navigation and copying. PNG, JPEG,
GIF and WebP previews are limited to 16 MiB; selecting an image opens its full
size. Preview displays HTML, SVG and scripts as text, never executed in Desk. Other
binary files, including PDFs, can be downloaded or opened by the associated
application of the computer the window runs on; a file on another computer is
first saved in that computer's Downloads. Executable formats and launcher files
are not launched from Desk.

Downloads use checked, bounded chunks over the same authenticated local or
encrypted remote connection. The browser assembles at most 128 MiB per file.
Cancel or close the viewer to stop a transfer. If the live file changes, refresh
before continuing; pages from different observed file versions are not combined.
Line navigation scans at most the first 128 MiB.

The browser supplies an observed file reference, not an arbitrary path. File
contents are not read just because a message is displayed. Direct network/UNC
and device path addresses are rejected; symbolic links resolve when opened.
This is not a workspace sandbox: normal host-user permissions and mounted
volumes still apply. References have a bounded worker cache; reopen their
message after a reference expires.

### Attachments and drafts

Attach files with the composer button, paste files/images, or drop them onto
the composer. Limits are eight files per message, 8 MiB per file and 32 MiB
combined. Draft files stay in this browser's IndexedDB until sent or removed;
message text stays in local storage. They survive a page reload, but unsent
drafts are not shared between devices.

**Conversation settings → Activity → Saved drafts** lists drafts whose conversation is no longer
available in the current workspace. Copy text and attachments to an empty
selected conversation, or download files directly. Originals remain, upload
handles are reset and uncertain delivery still requires confirmation. Copying
a draft sends nothing.

Each file is uploaded as soon as it is attached, if the conversation is open,
and otherwise when the message is sent. Sending waits for uploads under way.
An upload goes in bounded chunks and carries on after a dropped connection;
removing the file deletes the copy. Remote uploads use the encrypted relay
channel.

On a phone, a JPEG over 1 MB is saved again before it is kept: the same
resolution (up to 4096 pixels a side) and Exif details, at about a fifth of the
size, without the video clip that phones store in "motion photos". The limits
apply to the smaller file. Computers send files unchanged.

 Files receive private, generated host paths under
the Pi agent directory's `desk/attachments/`; original names cannot select a
destination or overwrite workspace files. PNG, JPEG, GIF and WebP contents
are passed to Pi's native image-input API when the selected model supports
images. Other files, and images with a text-only model, are supplied as host
file references for Pi's tools.

Keep submitted files with their native session history. The host retains
them rather than deleting files an accepted or queued prompt may still need.
Each conversation can store up to 128 MiB or 256 attachments. Unsubmitted
uploads older than a day are removed when that conversation starts another
upload. Clearing browser data deletes unsent drafts, not host files.

You can send text and files while Pi is still starting. The host saves admission
to `inputs.sqlite` before acknowledging it. **Pending messages** shows Waiting
for Pi, Confirming admission, or a failure. Cancel works before dispatch; once
dispatch begins, check the conversation rather than treating a disconnect as
cancellation. Up to 16 unresolved messages can be retained per conversation.

The arrow beside the main composer's send icon selects **Steer**, **Queue** or
**Send now** as the default for Enter and the send button, saved in this browser.
Changing the mode does not send the draft. Ctrl+Enter always interrupts and sends;
Alt+Enter or Ctrl+Q queues a follow-up; Shift+Enter or Ctrl+J inserts a new line.
Shift/Alt-clicking Send also queues a follow-up. The same icon controls work on
touchscreens; the phone keyboard keeps ordinary Enter for new lines. IME
composition does not submit. **In Pi** shows native steering/follow-up counts
and bounded previews, distinct from host admissions. Cancel and Send now target the
displayed message revision, never its position or preview. These controls are
unavailable on older workers until the conversation restarts.

Input is bound to that worker activation and native generation. It cannot drift
into another branch or a restarted worker. Startup messages use native follow-up
delivery in submission order. Uploaded files use a stable conversation scope;
only the host writes their metadata, and the native worker reads them.

A sent message leaves the box at once and shows, faded, at the end of the
conversation until the conversation or Pi's queue shows it; the box stays usable
meanwhile. The saved draft keeps it until admission is confirmed, and one that
can't be sent goes back in the box, before anything typed since. Home's chat
does the same.

The admission receipt survives reconnects and host restarts. Retrying unchanged
input reuses its receipt, including when Pi finished loading while the reply was
lost. Accepted payloads are removed from the admission store; native JSONL remains
conversation history. Failed or unconfirmed input retains its text and files.
**Review** lets you inspect, explicitly send again, or discard it. Startup failure
offers **Retry**; saved conversations instead offer **Resume**.
Restart never automatically sends retained input. Undispatched cancellations
release their file references for normal unused-upload cleanup.

### Accounts and connections

**Settings → Model accounts** manages sign-in on the chosen computer, without
selecting or starting an agent. Codex uses the native device-code flow; approve
it on the provider's page from any computer or phone. Other supported native
providers use their SDK sign-in methods, with prompts and masked key inputs in
Settings. Provider-specific callbacks may require manual completion or host
setup. Providers registered only by a session extension still use that
extension's setup.

Each saved account has a separate native credential store on the host. Existing
Pi credentials remain available as the default. A conversation chooses accounts
per provider; changing its selection requires idle work and does not change its
model, reasoning, defaults or messages. Branches retain their selection; SDK
children inherit it at creation and keep their own binding on later reuse.
OAuth refresh uses the native provider and serialized credential storage.
Subscription allowance snapshots are isolated by saved account.

When a turn stops because a sign-in no longer works (a refused renewal, a
rejected key, or none stored), Desk sends one phone notice for that sign-in on
that computer, also for Home and for conversations with watches set, whose
later wakes would fail the same way. Once the stored sign-in changes, renewed in
Desk, in Pi or by another conversation, Desk carries on each turn it stopped with
a note to the agent, reopening a sleeping conversation for it. Helpers are not
carried on: they reported the failure to the agent that started them.

Any other error that ends a turn of Home, or of a conversation that something will still wake, sends one phone notice
too, and no more until a turn of it goes through. A usage limit doesn't: the conversation carries on when it resets.

What is stored can't tell whether a sign-in still works: a provider can cancel one days before its stated expiry, as
when the plan changes. So each computer's Desk asks OpenAI and Anthropic every ten minutes, and when **Model accounts** opens,
with a request that uses no allowance. One they refuse is renewed at once, also for programs outside Desk that read
Pi's `auth.json`. When it can't be renewed, **Model accounts** says since when it is refused, the sidebar has **Sign in to …
again** under that computer, and a phone notice goes out. Other providers' sign-ins are found refused when a conversation's turn stops
on one.

Sign-in operations have durable receipts. An interrupted or unconfirmed sign-in
is not restarted automatically. Cancelling an unconfirmed attempt fences its
operation ID against late admission. Verification codes and pending prompt
values are not saved in those receipts. Closing Settings leaves host-owned
sign-in running. Account profiles are retained; adding one does not overwrite
other credentials.

MCP connections subscribes to the adapter's documented `status/v1` channel and
uses its registered commands for connection refresh, OAuth, enable/disable and
logout. A fully deferred adapter may publish no server inventory until Connect
initializes it. No additional MCP client or credential store is created.
Configuration uses **Conversation settings → Pi settings & files**: effective settings, scoped saved
values and native resource metadata, with protected previews and checked editing. The adapter's guided
terminal-only setup screens remain host setup operations. A stdio server with
its own credentials, such as a local Gmail wrapper, keeps that server's setup
procedure; the adapter's OAuth command applies to HTTP OAuth servers.

Chrome opens the installed native DevTools extension's RPC settings, tool
selection and diagnostics. It operates the host's browser. A phone does not
need Chrome remote debugging or access to the host's loopback port.

### Session ownership

Desk acquires a writer lease before opening a session. Install the repository's
`pi-session-ownership` integration before moving sessions between the app and CLI.
An explicit **Resume** stops active work in the participating desktop Pi session,
requests its normal shutdown, and waits for its writer lease to release. Desk then
opens the newly saved history, including desktop branch changes. Unrelated
sessions are not stopped, and automatic recovery does not request takeovers.
Existing terminals must reload the updated extension or be closed manually once.
Desk never force-kills a PID or removes a live lock.

The CLI opens files before the extension runs, so its guard cannot
prevent earlier legacy-file migration or metadata repair. Unmodified writers
do not participate in the lease. Desk does not patch Pi to hide this boundary.
Use `--session-dir` to select a session store; otherwise the normal environment
and Pi settings apply.

The SDK version is pinned in this package. Credentials and installed resources
come from the normal Pi agent directory, including `PI_CODING_AGENT_DIR` when
set. Do not copy credentials into the application.

## Structure

Remote access setup is in [RELAY.md](RELAY.md).

- `src/host/engine.ts`: Pi SDK and session lifecycle.
- `src/host/presentation.ts`: structured views and user interactions.
- `src/host/integrations.ts`: documented third-party status and command bridges.
- `src/host/transcript-feed.ts`: shared native message projection for roots and children.
- `src/host/worker.ts`: private process protocol and command receipts.
- `src/host/server.ts`: the host's conversations, their workers, inputs and saved references, and its lifecycle.
- `src/host/host-http.ts`: local HTTP server, process controls and pairing; `host-api.ts` and `session-routes.ts`: the app's API.
- `src/host/host-events.ts`: change delivery to browsers and the reconnectable event stream.
- `src/host/dashboards.ts`: keeps the pages that agents serve running, and lists them; `dashboard-frame.ts` and `dashboard-request.ts`: show one on another device.
- `src/host/sign-in-checks.ts`: asks providers whether they accept the stored sign-ins, and renews one they refuse.
- `src/host/host-updates.ts`: update checks, automatic host updates and conversation restarts.
- `src/host/account-connection.ts`: workspace identity, relay and the agent network to other computers.
- `src/host/agent-operations.ts` and `conversation-moves.ts`: agents' requests of this computer, and moving conversations.
- `src/account/`: delegated-token validation, device directory and credentials.
- `src/host/account-identity.ts`: native sign-in and protected persistence.
- `src/host/publish-app.ts`: separate website configuration and headers.
- `src/host/relay-server.ts`: opaque routing and proof-of-key admission.
- `src/host/relay-connector.ts`: outbound connection and device authorization.
- `src/client/`: responsive conversation interface.
- `src/shared/protocol.ts`: serializable app messages.
- `src/shared/account-channel.ts`: credential-bound ephemeral handshakes.
- `../pi-ui/`: lightweight presentation discovery for extensions.
- `extensions/desk.ts`: native setup and management command.
- `manage/`: immutable source preparation and stable-launcher selection.

The app is an optional package. Its frontend and server dependencies are not
part of ordinary pi-plugins extension loading.
