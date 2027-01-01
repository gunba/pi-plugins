# Dashboards

One tool, `dashboard`, for web pages and apps that an agent serves on the user's computer for him to look at: a benchmark's
results, a console for a game, what's on this week. They are listed in Desk's **Dashboards** page, where he opens, starts
and stops them. Without it, each agent wrote a service of its own, and nothing listed them.

| Call | Does |
|---|---|
| `dashboard({action: "add", name, command, port})` | adds one, or changes the one of that name, and starts it; also `folder` (default: the working folder), `about` (what it shows, in a sentence) and `path` (the page to open, when it isn't `/`) |
| `dashboard({action: "start", name})` | starts it, or restarts it when it runs, for changed code |
| `dashboard({action: "stop", name})` | stops it, and keeps it stopped |
| `dashboard({action: "remove", name})` | stops it and takes it off the list; its files stay |
| `dashboard({action: "list"})` | each one's address, state, command and log, and why one that should run doesn't |

`add` and `start` answer once the page does, or say why it doesn't, with the last of its output. They warn when the server's
headers (`X-Frame-Options`, `frame-ancestors`) keep Desk from showing the page.

The command serves the page on `port` of 127.0.0.1 and keeps running. It runs at normal priority, unlike agents' other
commands, so put `nice` before one that computes for long. It has none of Pi's own environment variables, and is asked to
end (SIGTERM) before it is made to. Desk shows the page in a frame, so links to
other sites need `target=_blank`, and browsers block `alert`, `confirm` and `prompt` there.

## Who runs them

`<agent folder>/dashboards` has a file for each dashboard and the picture that Desk draws for it, and `dashboards/run` its process, output and how it ended.
`store.ts` works on these files for both Desk and the tool, so the tool also works in terminal Pi without Desk, and either
sees what the other did. pi-watch's runner process runs the commands, so they go on while Desk and conversations close,
restart or update.

Desk keeps those that are on running (`pi-desk/src/host/dashboards.ts`): it starts them after the computer restarts, and
again when one ends by itself. One that ends within a minute five times in a row is left, with the reason in the list,
until someone starts it. A log over 5 MB is emptied. Another program, such as a desktop icon, starts one by writing
`"on": true` to its file.

A dashboard shares Desk's part of the processor and memory with the agents' commands. One that must never wait for them,
such as a console that acts in a game, takes a part of its own: put `systemd-run --user --scope --quiet --collect` before
its command (Linux).

Each computer has its own list. Desk's page shows the lists of all of them, and can open, start and stop any. In a browser
on its own computer a dashboard is framed at its address on 127.0.0.1; Chrome asks once there whether Desk's site may reach
that computer.

## On a phone, or another computer

There Desk passes the page's requests on (`pi-desk/src/host/dashboard-frame.ts` says how), and the dashboard's server gets
them as if its page at home had made them: the same addresses, `Host` and `Origin`. What differs:

- `EventSource` and `WebSocket` don't work: poll with `fetch`.
- An answer can be 20 MB at most, and a request's body about 750 KB.
- Cookies the server sets are not kept.
- All dashboards share one `localStorage` on that device, so give keys a name of their own.
- Links to the dashboard's own pages can't open in a new tab.
- Every load fetches every file again, over the phone's connection.
