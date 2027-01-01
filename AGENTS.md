# Development

Use Node 22.19+ and the pinned dependencies. Run commands from the repository
root unless using `npm --prefix pi-desk`.

Choose checks for the changed code:

- Extensions: `npm run typecheck` and the relevant existing test file, for example
  `node --test pi-output-budget/tests/tools.test.mjs`.
- Narrow a regression run with
  `node --test --test-name-pattern="pattern" path/to/file.test.mjs`.
- Desk: `npm --prefix pi-desk run typecheck` and the relevant
  `node --test pi-desk/tests/<name>.test.mjs`.
- Desk client or packaging changes: `npm --prefix pi-desk run build`.

Do not run the full suite by default. Reserve `npm run check`, plus Desk's
typecheck/build, for integration or release validation.

Main pushes run Linux/Node 22 and Windows/Node 24 CI. `workflow_dispatch` runs
all four OS/Node combinations. Main uses eight Windows and four Linux test
shards; manual validation uses four Windows and three Linux shards per Node
version. Each shard has two file workers. Typechecks and builds have a separate
job per OS/Node combination; Linux performance checks have an isolated job.
The main matrix has 15 jobs; the full manual matrix has 20. Installed dependencies are reused only
for identical locked inputs, runner image, Node version and installation recipe.
Project installation hooks and copied file dependencies disable this reuse.
Feature pushes and pull requests do not run CI. The four-way native runtime build
runs for `pi-desk-v*` release tags. For non-publishing validation after CI passes,
dispatch `desk-release.yml` on the branch with `verify-only: true`; this skips
artifact uploads and publication without bypassing the native runtime checks.

# Releasing and deploying

A release takes about 20 minutes. If it is taking much longer, something is
broken: stop and tell Jordan what failed in one plain sentence.

1. Bump `version` in `pi-desk/package.json` (and the root `package.json` when
   plugins changed). Commit, push `main`, `gh run watch` the CI run.
   If a test flakes, fix every test with that pattern in one pass.
2. `git tag pi-desk-v<version> && git push origin pi-desk-v<version>`, then
   `gh run watch` the `Desk release` run.
3. On each computer, `pi update --extension git:github.com/gunba/pi-plugins`
   so terminal Pi matches. Running conversations are not affected.
4. Update each computer's host: **Settings & tools → Computers → Update now**,
   or on that computer, from `~/.pi/agent/git/github.com/gunba/pi-plugins`,
   run `node pi-desk/manage/deploy.ts host <version>`. Host updates do not
   interrupt running conversations; do not wait for them to go idle.
5. The Sydney server (`ssh pi-desk-sydney`) publishes the website and installs the
   relay and account service from the Desk version it runs. After updating its host,
   `node pi-desk/manage/deploy.ts website` waits until the website serves the release.
   Its root service (`/usr/local/sbin/pi-desk-services-update`) takes only the version
   from Desk and installs the code from that GitHub release, checked against GitHub's
   digests. The `desk` account has no admin rights; root tasks use
   `ssh pi-desk-sydney-admin`, which needs Jordan's YubiKey (PIN and touch), so ask him.
6. Tell Jordan the version, which computers run it, and which open
   conversations still need a restart to pick up plugin changes. Done.

# Following Pi

Jordan decided (13 Dec 2026) that each new Pi, Claude sign-in and Antigravity
provider release is reviewed before Desk is released with it.
`.github/workflows/pi-update.yml` proposes the pins on one
`updates/pi-<pi>-auth-<auth>-acp-<acp>` branch per set of versions,
runs CI there and opens a review issue; it never pushes to main or releases.
Open the PR from the issue (the workflow's token cannot). If CI fails after the
push, fix it on that branch and dispatch CI there; scheduled checks leave
existing branches alone. Delete an abandoned branch to regenerate it.
GitHub runs the hourly schedule only a few times a day, so the Pi Desk Developer
conversation on Jordan's desktop runs `~/.local/share/pi-desk-dev/tools/pi-follow.sh`
every 15 minutes in a watch; it starts the workflow once for each new pair and
wakes the conversation when the proposal or a failure issue appears. Passing
tests do not show that Desk supports a release. For each one, read Pi's CHANGELOG entry and check every change that touches
codemode, the extension API, tools, providers or models against the plugins; add
new models to `pi-context-window/config.ts` and support their features. Check
private Pi hooks, queue handling, tool visibility and compaction in new, resumed
and child sessions. Document
the results on the PR and run CI on its final commit before merging. Only then
follow the release steps above and confirm the fixes in a new conversation.

Running conversations keep the code they started with. Plugin fixes (command
guard, tools, providers) reach a conversation only after it restarts: idle ones
have **Settings & tools → Conversation → Restart on Desk <version>** (or
`POST /api/sessions/<key>/restart {"replace":true}`). Do not script it further;
name busy conversations and let Jordan restart them.

Do not:

- write per-release scripts, receipts, before/after captures or hash checks;
  CI and the updater already verify releases;
- run isolated loader/inspector checks or the full suite on the hosts;
- add your own timeouts to staging or updates; Windows unpacking is slow;
- coordinate another computer's agent with GO/NO-GO messages, or hold an
  update because some conversation is busy;
- report progress in abbreviations, hashes or PIDs. Use plain sentences.

Desk deletes runtime versions nothing uses before preparing another. A process
that runs a version from outside Desk must be listed first, which keeps the
version until 14 days after another is installed:
`node pi-desk/manage/deploy.ts prune --keep <runtime id prefix>`.

When a fix is meant to change behaviour Jordan sees (a prompt, a block, a
layout), confirm that behaviour is gone in a new conversation before
reporting it fixed. Check for older copies of the same feature still loaded,
such as `~/.pi/agent/extensions/*`.
