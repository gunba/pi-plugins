# Gemini through Antigravity

Pi signs in to the Google AI Ultra plan itself (provider `google-ai-ultra`), which draws on a monthly allowance Google
gives eligible third-party apps during its pilot (through 9 January 2027). Antigravity has its own allowance, separate
from that one ([Google](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/)),
so Desk offers both; the model menu lists each as its own group.

This plugin loads [`pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider), pinned in
`package.json` and followed by the Pi update workflow like the Claude sign-in extension. It adds the
`antigravity-acp/*` models: the Gemini models of the signed-in Google AI plan, run by Google's own Antigravity ACP
server, which the provider downloads from the [ACP registry](https://github.com/agentclientprotocol/registry) on first
use and checks against the registry's digest (about 100 MB to download on Windows and 270 MB on Linux; 815 MB on disk on
Linux). Pi never handles the Google sign-in token: the server keeps it, under
`~/.pi/agent/antigravity-acp-provider/`, and Pi's `auth.json` holds only a marker.

## Signing in

On each computer that should offer it: Desk's **Settings → Model accounts → Google Antigravity (ACP) →
Sign in with Google**, or `/login antigravity-acp` in terminal Pi. The first sign-in downloads the server. Sign-ins are
per computer and are not mirrored. Google's sign-in page redirects to the server on `127.0.0.1`, so finish it in a
browser on the same computer; on Linux without a display Desk shows the link and asks for the final redirect address
instead (not available on Windows).

## Behaviour

- Gemini receives Pi's system prompt, history and tools (as `pi_codemode` and other `pi_` tools over a local MCP
  bridge), so Pi's command guard and Desk's change tracking apply as for other models.
- Pi's tools are declared to Gemini in full, as Antigravity's own are, rather than listed by name. Antigravity's own
  tools that Pi's cover (commands, files, search, the web, questions, subagents, timers) are turned off, as they
  bypassed Pi's command guard and Desk's change tracking.
- Pi's system prompt reaches Gemini in the first message of a session, below Antigravity's own instructions. The server
  accepts a client's system instructions, but in November 2026 it refused every model call of a session whose
  instructions held Pi's opening line ("… running inside pi, a coding agent harness …"), with "Resource has been
  exhausted" and a full allowance; Google's terms forbid consumer sign-ins in third-party harnesses.
- Antigravity's remaining actions (image generation) run unasked in the package by default; here a
  computer without a saved choice asks first (`permissions: "default"` in `config.json` beside the token). Where
  the question cannot be shown, the action is refused. `/antigravity-acp permissions` changes it.
- Outside `yolo`, Antigravity would also ask before each call to Pi's tools; those run unasked here, as Claude's do.
- Gemini's thinking text is not available: the server asks Google for none, and Google sent none when a test request
  asked for it (November 2026). The thinking block holds the provider's notes on Antigravity's own actions; its notes on
  calls to Pi's tools are left out here, as each call shows as that tool's card.
- A message that arrives while Pi's tools run (Jordan's, or another agent's) goes to Gemini with the tools' results;
  the provider passed on only the results.
- The provider starts a separate server to list models whenever Pi refreshes them (each conversation start, each
  opening of the model list); here a list is reused for 12 hours.
- On Windows the server unpacks about 140 MB into a new temporary folder at every start and Defender scans it: a
  start took 10 to 27 s on the work laptop, where the provider allows 30 s. Here a connection waits up to 2 minutes,
  an idle server is kept for 30 minutes instead of 5 (about 170 MB each), and the allowance gauges are refreshed at
  most every 15 minutes. The provider stops a server by ending its processes, which leaves its unpacked folder
  (`%TEMP%\_MEI…`) behind; folders whose server has ended are deleted.
- On Windows the server's HTTPS goes through a proxy inside the Pi process (`relay.ts`). Behind TLS inspection
  such as the work laptop's Netskope, which signs every site with RSM's certificate, the server's Python refused every
  chain (it verifies strictly, and RSM's intermediate certificate lacks Key Usage), so sign-in failed at the token
  exchange. Node verifies and reaches each site, and the server is shown it under a certificate from a local authority
  (`relay-authority.pem`, its key included, beside `config.json` and the sign-in token); the traffic still passes the
  inspection. Only names on port 443 are relayed. The server trusts
  `ca-bundle.pem`: the certificates Node trusts (Windows' own and `NODE_EXTRA_CA_CERTS` included) and the local
  authority's. A server whose environment names its own proxy or certificate bundle is left alone.
- The server cuts one message at about 192 KB, so the provider sends a new session Pi's instructions and only the newest
  180 KB of the conversation, and a running session only what was added since its last turn (`opening.ts`). A
  conversation switched to Antigravity in Desk that doesn't fit is compacted first, and compactions on Antigravity
  write their summary as one more turn of the conversation's running session, which has seen more of it. Without
  one, a separate session reads the conversation in parts of about 140 KB and closes after writing the summary.
  It gets neither Pi's system messages nor its tools. The provider would otherwise restore tools declared in those
  messages even if the reader asked for none. Desk leaves out thinking and keeps up to 1,000 characters at each end
  of long tool arguments and results, less if needed to aim for three parts. With four full parts Neon started
  summarising the history itself before Desk had finished sending it (`pi-compaction-context/extensions/antigravity.ts`).
- `index.ts` loads before the provider and `adapt.ts` after it; Desk's sign-in loads the provider and `adapt.ts`.
  `adapt.ts` replaces members the package does not export and skips any it no longer finds, so check it after each
  provider update.
- `/antigravity-acp doctor` shows the server, sign-in, permission mode and any Pi tool the bridge left out;
  `/antigravity-acp quota` shows Antigravity's remaining allowance.

## Google's terms

Google's Antigravity terms forbid using a consumer sign-in through third-party software, and its staff have said that
wrapping the server in another agent's harness is not permitted. Accounts banned so far, in waves since February 2026,
had sent requests with the sign-in token from other software, used proxies, or rotated several accounts; no ban has been
traced to the unmodified server driven over ACP, but that route is recent. Use one account, sign in only on computers
you use yourself rather than servers in a datacenter, and stop at the first "service has been disabled" or "verify your
account" error. A ban covers Antigravity and Gemini CLI, not the rest of the Google account; one appeal is allowed.
