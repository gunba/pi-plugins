# Home

Home is Jordan's page and one persistent Pi conversation on the workspace server
(the computer that keeps conversation copies). Its model
and reasoning level are chosen under **History**, as in any conversation, and stay as
chosen; the helpers it starts for scheduled jobs use the same ones. A new Home starts
on the server's default model. Local-only Desk keeps Home on that computer.

## Tasks

Jordan's tasks are a Markdown file the Home conversation keeps,
`~/.pi/agent/home/tasks.md` on the workspace server: tasks with their subtasks as
checkboxes, dates, appointments, routines with their repeat rules, and a Today
section. It is the only task list. Jordan changes it on the page or by telling Home;
agents add work for him by messaging Home with `agent_send`. A daily job at 05:00 Perth time
brings the Today section up to date.

## Page and conversation

Home shows the tasks file as Jordan's page, styled like the rest of Desk, with the
live work (questions, approvals, working agents, blocked plans) above it as chips
that open their conversations. The agent keeps the page organised: each `##`
section is a column, side by side on a wide screen and stacked on a phone, in the
order written, with Today first; `###` groups things within a column; text before
the first `##` spans the page; HTML comments hold the agent's own notes and are not
shown. Live work comes from Desk directly, so it never needs an agent turn. Two
timelines of next wakes follow the chips: Home's own watches, labelled with their
job, which open its list of watches; and other conversations' watches.

Jordan can change the page himself. A click on a task, a note or a heading writes it in
place: Enter keeps it and starts the next line, Tab moves a line in or out, and Escape
drops the change. Pointing at one shows its controls: **+** adds a line beneath an item,
or a task under a heading, and **×** deletes it, asking first when tasks go with a
heading. A heading with nothing under it shows **+ Task**; each column ends with
**+ Task** and **+ Heading**; **+ Column** and **Edit page**, for the whole file, are at
the top. Each change is saved over the version of the file he sees; if Home changed it meanwhile,
nothing is written and he is told to make the change again. Home is told to re-read
the file right before each change it makes, so it doesn't undo his.

The conversation sits beside the page on a wide screen. On a phone it shares the
screen with the page, split by a bar Jordan drags. It follows new messages while
it is scrolled to its end. The composer supports files, dictation and a saved
delivery receipt, using normal Desk uploads and input admission. **History** opens the complete native
conversation, including questions, approvals, tool activity and recovery
controls. The header shows the model and the last turn's cost.

Home is a normal Desk worker, not a side model call. Watches, approvals, native
queueing, model credentials, MCP, agent messaging, compaction and host-update
reattachment use the normal worker lifecycle.

## Email

Every agent, Home included, emails Jordan with the `email` tool (pi-agents): a
subject and a Markdown body. It goes only to him, from his Gmail account to itself.
The request goes to this computer's Desk when Pi here has the Gmail connection
(`mcp.json`'s `gmail` server), and otherwise to the first, by name, of the
connected computers that announce `email`; the work laptop has no Gmail
connection and sends through the server. That Desk (`src/host/email.ts`) turns the
Markdown into HTML and plain text, adds a line saying which agent sent it from
which computer, starts the Gmail connection and calls its `send_to_self`. A watch's
program can send one for its conversation. Each email is recorded for a week in
`emails.json` in Desk's data folder, and one agent sends at most 30 a day. Nothing
is retried: after an uncertain result the agent checks Sent.

## Gmail sending

The existing Gmail adapter already has `gmail.compose` and `gmail.modify` scopes.
Google's [drafts.send endpoint](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send)
and messages.send accept either scope, so sending needs no additional OAuth grant.

`manage/gmail-send.mjs` adds `send_to_self`, for the `email` tool, and
`send_draft`, for a draft an agent made. In the Gmail MCP adapter, before
connecting its stdio transport, import and register them:

```js
import { registerGmailSendDraft } from "/path/to/pi-plugins/pi-desk/manage/gmail-send.mjs";
registerGmailSendDraft(server, gmailRequest, z);
```

Packaged Desk also includes this adapter as `dist/manage/gmail-send.js`. It reuses
the adapter's request and credential handling and adds no token handling or refresh
script. Sending checks the authenticated account, writes the required From header
into the draft, and has no automatic retry: an uncertain result requires checking
Sent and whether the draft still exists. The tool reports success only when Gmail
returns a sent-message ID.

The workspace server has a headless Chrome service (`pi-chrome`, DevTools on
loopback port 9222) and Gmail MCP configured in `~/.pi/agent/mcp.json`. A new Home
conversation picks up configured tools normally; a running one needs a restart
after MCP configuration changes. Credentials and private job instructions do not
belong in the repository.

## Scheduled jobs

Jobs live under `~/.pi/agent/home/jobs/` on the workspace server: an `index.json`
manifest, and per job `instructions.md`, `schedule.ics`, `baseline.md` and a mutable
`state.json`. All schedules use **Australia/Perth**, whatever the server's location
or clock. `home_jobs` lists each job with its next absolute ISO deadline, which Home
passes unchanged to `watch.until`.

| Job | Schedule | Delivery |
| --- | --- | --- |
| Start of the day | Daily 05:00 | Updates the tasks file's Today section |
| TV alerts | Daily 09:00 | Home + phone, only worthwhile new releases |
| AI job shortlist | Daily 09:00 | Home + phone, only new qualifying roles |
| YouTube watch guide | Daily 09:08 | Email from/to the address in the private instructions |
| Promotional email review | 1st of each month, 09:08 | Home + phone; sender approval required before unsubscribing |
| WoW Forever news | Daily 09:00 and 18:00 | Home + phone, only meaningful new information |
| Hacker News and alphaXiv roundup | Daily 09:00 | Home + phone, only worthwhile new material |
| Proactive email triage | Every two hours, 07:00 to 21:00 | Selective Home + phone heads-ups; otherwise silent |

On each wake Home re-reads the job's files, arms its next watch first, then does the
work and records checks and deliveries in `state.json`, so compaction cannot lose
job rules or dedup history. `home_notify` saves an update in Home and sends a phone
notification; a zero-recipient push response is a delivery failure. The YouTube job
checks Sent for a guide already sent that day as well as repeated video IDs.
