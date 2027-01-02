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

## The dashboard

Home's page is a folder that the Home conversation owns, `~/.pi/agent/home/page/`:

| File | What it is |
| --- | --- |
| `index.html` | The page: HTML, styles and script. Its first comment lists what Desk gives it and accepts from it |
| `assets/` | Files the page names as `assets/NAME`, put inside it |
| `data/NAME.json` | What the jobs found, given to the page as `data.NAME` |
| `pictures/` | Images the data names as `pictures/FILE` |
| `state.json` | What Jordan did that isn't a task: stories sent, opened and dismissed |
| `versions/` | The last 20 versions that a browser showed without an error |
| `problem.json` | Why the page Home wrote doesn't work |
| `desk.html` | Desk's own newer page, once Home has changed `index.html` |

Desk puts its own page (`public/home/index.html`) there, and a newer one with each
release while Home hasn't changed it. The page runs in the sandboxed frame that agents'
pages use, without network, storage or Desk's own data, and gets everything from Desk:
the tasks as an outline, the live work on every computer, Home's watches, the jobs' data
and the state. `src/host/home-app.ts` reads the folder and `src/client/home-board.tsx`
runs the page and carries out the few actions it may ask for. Those that send a message
need a click of Jordan's. If a page throws an error before `desk.ready()`, or hasn't called it
after 10 seconds, Desk shows the last version that worked, says why, and offers to ask
Home to fix it. A new version waits while Jordan is typing in the page.

Jordan changes his tasks in place. A click on a task, note or heading edits it, with
fields for the date and time; Enter saves, Escape cancels, Tab moves a note in or out.
Pointing at a line shows its pencil, **+** (a note beneath) and **×**; each list has
**+** and a menu for renaming, headings, new lists and the whole file as text. Ticked
tasks hide behind "N done". The page asks for a change to a line it names with its
text, and Desk makes it only if that line is still so, and saves over the version of the file he
sees; if Home changed it meanwhile, nothing is written and he is told to try again. Home is
told to re-read the file right before each change it makes. When he moves the date of a
task with a reminder, Desk asks Home to move the reminder.

News stories can be sent to an open or closed conversation
(`POST /api/sessions/<key>/message`, which opens a closed one), to Home, or to a new one.

The data files, newest first:

- `news.json`: `{ days: [{ date: "2027-01-01", stories: [{ url, title, site, icon, gist, text, to, why, score, part }] }] }`.
  gist is two or three plain sentences with the result in bold, text the full summary, to the
  title of the conversation it suits, why what it may change there, score 0 to 1 from the
  ranker, and part the tab and heading it stands under, "Roundup" unless it says otherwise. The page shows
  three days, each part's most interesting stories first, and below the tabs whom they are for.
- `watch.json`: `{ items: [{ title, detail, url, picture, added: "2027-01-01", why }] }`, shown for five days.
- `mail.json`: `{ items: [{ title, detail, url, added }] }`, shown for seven days.

The [agents](README.md#inbox) and, under them, the conversation are Desk's own. On a wide
screen they sit where the page leaves room for them (`#chat`), or beside a page that leaves
none; the button at the right of the header hides all of the conversation but its latest reply.
An agent opened from the list covers part of the page. On a phone the page has the
whole screen, drawn at 88%, and lists the agents itself, and **Chat** in the header opens the conversation over
it, full screen; a dot there marks a reply Jordan hasn't read. A notification from
Home opens the conversation too. It follows new messages while
it is scrolled to its end. The composer supports files, dictation and a saved
delivery receipt, using normal Desk uploads and input admission. **History** opens the complete native
conversation, including questions, approvals, tool activity and recovery
controls. The header shows the [dashboards](README.md#dashboards) of every computer, Home's next jobs, the
model and the last turn's cost; on a phone, how many agents need Jordan, a button for the dashboards and **Chat**.

Home stays open behind Desk's other pages, so that going back to it shows it at once, as it was. There it asks for news every
ten seconds, in front every second and a half. Started on Home, Desk shows the page and the conversation when both are ready.

Home is a normal Desk worker, not a side model call. Watches, approvals, native
queueing, model credentials, MCP, agent messaging, compaction and host-update
reattachment use the normal worker lifecycle.

## Voice calls

The button with sound waves starts a call: the message box's send button while the box is empty, and on a phone also
the one beside **Chat**. OpenAI's live voice hears and speaks by itself. It starts with what the page shows (tasks,
what is coming up, agents, two days of news, things to watch, email notices), the last messages and the end of the
last call, and is told of changes, so it answers most questions within two seconds. What has to be done, looked up or
checked it passes to Home as Jordan's message, marked **Spoken**. Home takes that in at its next step, even in the
middle of other work, and the voice tells him what Home writes.

A strip at the sidebar's foot, and above the page on a phone, shows the call on every page of Desk: what it is doing,
the last words, the voice, mute and end. A goodbye ends the call, and so do 15 quiet minutes. It goes on after a
dropped connection, for up to two minutes, and after the page is loaded again. The call stays in Home's log as **Voice
call** with all that was said, and Home's conversation is given the part it wasn't told, without a turn.

Calls use the ChatGPT sign-in on the workspace server and count towards its allowance. `src/host/voice.ts` answers the
browser's offer with it; the sound then goes between the browser and OpenAI directly. Codex's own voice uses the same
route. OpenAI doesn't describe it for other apps, so it can change or close without notice.

`src/client/voice-call.ts` holds the call, for any agent a voice speaks for. `home-voice.tsx` is Home's side of it,
and `home-call.ts` what the voice is told and how it is to behave.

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
| YouTube watch guide | Daily 09:08 | Home's Watch panel |
| Chinese AI news | Daily 08:30 | Home's News, under its own heading |
| Promotional email review | 1st of each month, 09:08 | Home + phone; sender approval required before unsubscribing |
| WoW Forever news | Daily 09:00 and 18:00 | Home + phone, only meaningful new information |
| Hacker News and alphaXiv roundup | Daily 09:00 | Home's News + phone, only worthwhile new material |
| Proactive email triage | Every two hours, 07:00 to 21:00 | Selective Home + phone heads-ups; otherwise silent |

On each wake Home re-reads the job's files, arms its next watch first, then does the
work and records checks and deliveries in `state.json`, so compaction cannot lose
job rules or dedup history. `home_notify` saves an update in Home and sends a phone
notification; a zero-recipient push response is a delivery failure. The YouTube job
checks its records for a guide already published that day as well as repeated video IDs.
