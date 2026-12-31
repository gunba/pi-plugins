# Security

Pi Desk grants access to a Pi account, not just its conversations. An authorized
browser can run tools with the computer user's permissions: read files and
credentials, change code and launch processes. It is not a sandbox. Run the
connector as an ordinary user.

This implementation has not had an independent security audit. It supports one
trusted owner, not mutually untrusted users or project-level access roles.

## Trust boundaries

There are three separate services:

- **Static app:** delivers the browser code. Its publisher is trusted.
- **Account authority:** approves new devices after the owner's Google sign-in, owns the device directory,
  issues short-lived device credentials and answers membership checks. It is
  trusted to authorize access to the computers.
- **Routing broker:** connects browsers to computers and forwards ciphertext.
  It does not receive Google sign-ins, account signing keys, Pi credentials
  or native conversations.

Compromising only the broker must not grant PC access. Compromising the account
authority can authorize an attacker. Compromising the app publisher can deliver
JavaScript that uses the signed-in browser's authority to issue commands.
Encryption and Content Security Policy do not protect against malicious
deployment of the app's own code.

Separate services must also have separate runtime secrets and publishing
permissions. Sharing a hosting plan does not isolate them from a compromised
hosting administrator or underlying platform.

## Authentication and access

Each computer and browser has its own P-384 signing key, and every account request
proves possession of it, binding the method, URL, body, timestamp and replay
identifier. A new device asks to join with that proof and receives a single-use
approval link and code. The owner opens the link, signs in with Google and
approves the device after matching the code. The authority exchanges Google's
code itself, with its client secret and PKCE, and accepts only an ID token signed
by Google for its client, with the request's nonce, the owner's verified email
and, after the first approval, the pinned Google account ID. Approval enrols the
key; Google is not used again until another device joins.

The authority issues signed device credentials lasting ten minutes, bound to the
workspace, device ID, role and public key. A public device credential alone is
not a bearer key for opening a channel.

Every signed-in browser discovers the same account directory. Access covers
each enrolled computer's Pi host, not a single conversation or a read-only role.
Renames and removals apply account-wide. There are no remote invitation secrets
or per-browser/per-computer grants.

Both endpoints independently check membership and key identity with the
authority. Membership leases last at most 60 seconds, bounded from the start
of the request using a monotonic clock. Renewal runs every 20 seconds. An
outage is not permission to extend a lease: expired or revoked peers lose new
command and event access. Already admitted work and bytes already sent cannot
be recalled. Revocation does not stop that work or reverse its effects.

Removing an enrolment revokes that device's key. Maintained clients require a new
approval to enrol again. Anyone who can sign in to the owner's Google account can
approve a new device: protect that account with MFA, and address its compromise
at Google as well.

Folder browsing uses that same host-wide authorization. It accepts directory
paths for navigation, lists folder names and samples native session headers for
recent projects; it does not load project extensions. Direct network/device
paths are rejected, but ordinary host permissions and mounted volumes still
apply. This is separate from file-content downloads, which require a reference
observed in a conversation.

Native file open/reveal actions require that same observed reference and a
current file-version check. They use authenticated POST requests, never paths
supplied by the browser, and launch OS handlers with literal arguments rather
than shell commands. Opening happens on the computer the window runs on. A file
on another computer is fetched by the browser and handed to this computer's
Desk, which saves it in Downloads (reusing an identical copy, never overwriting
another file) and opens it there. Only a window on that computer may hand it
files: one its host serves on loopback, or the account app connected over the
loopback port; relayed requests are refused. With no Desk reachable there, the
browser downloads the file instead. Executable binaries, executable Linux files
and known launcher/script file types are never launched: a received one is saved
and its folder shown. Associated applications still process document content
under the host user's permissions.

## Encrypted connections

Computers connect outbound; no inbound PC port, router forwarding or VPN is
needed. Host admission at the broker requires a fresh challenge signed by the
enrolled key. Browser and computer then independently verify each other's
authority-issued credential and possession proof.

Each channel uses fresh ephemeral ECDH P-256 and ML-KEM-1024 keys. Signed proofs bind the
intended computer, both roles, channel purpose, API/protocol revisions, nonces
and ephemeral keys. HKDF binds the handshake transcript and derives separate AES-256-GCM
direction keys. Ordered counters reject reused frames; message sizes,
incomplete transfers and queues are bounded. Credential renewal cannot change
the peer's identity or key. HTTPS/WSS protects the outer connection.

This replaces durable shared message secrets with ephemeral channel keys. It
is not a claim of audited forward secrecy or guaranteed erasure of JavaScript
runtime memory. A compromised endpoint can access its live keys and content.

Party traffic uses a separate host-to-host purpose, authorized only between
computers belonging to the same owner. It carries bounded agent directories,
party messages and membership/lifecycle operations, not transcripts or a browser
API tunnel. Receiving computers validate local membership epochs and own their
sessions and child drivers. Resuming an existing party member does not require a
new human approval; creating an agent requires the native approval dialog.
Discovery and invitations cannot start it. Paused delivery remains in force. This shares agent-written context across trusted computers;
it does not make peer text trusted human instructions.

The broker can observe connection metadata, withhold traffic, disconnect peers
and record ciphertext. It must not also serve the app or hold its publishing
credentials, the authority's signing key, or access to its private directory.

## Post-quantum

On 30 December 2026 the NSA, CISA and NIST asked for faster migration away from 256-bit elliptic curves. For Desk the
channel's own encryption matters most: on a network that inspects TLS, as at Jordan's work, it alone hides what
passes, and a recording could be read later if its key exchange is broken.

- **Key exchange:** the channel's keys are derived from an ECDH P-256 secret and an ML-KEM-1024 secret together, so
  both would have to be broken. ML-KEM is `@noble/post-quantum`, which has had no independent audit; a fault in it
  leaves the ECDH secret. The offer and answer carry ML-KEM's parts inside the signed proofs, and one without them, as
  from a Desk before 0.5.547, is refused.
- **Signatures** can't be forged after the fact, so they come second: devices and the authority use P-384, which the
  NSA still accepts, not yet a post-quantum signature. A device enrolled with a P-256 key moves by itself when it next
  connects, with `/devices/<id>/key`: its present key signs the request, and the new key signs a proof that the device
  holds it. P-256 keys are still accepted, for devices that haven't connected since. The authority makes its P-384 key
  at its first start, as `signing-key.json` in its data directory.
- **Phone notifications** use P-256, which the Web Push standard prescribes.

## Dashboards on other devices

A dashboard answers on its computer's loopback port only. On another device, the app frames a page at the relay's
origin, where nothing of Desk's is stored, and passes that page's requests over the encrypted channel to the computer,
whose Desk asks the dashboard. An enrolled browser can so reach the ports of dashboards that are listed and running,
and no others: the app names the dashboard, and the page gives only a method, path, headers and body.

The page and its service worker come from the relay's server (`dashboard-frame.ts`). They hold no key and see only
what the open dashboard sends and gets, but a compromised relay server could change them, and so read or act in
dashboards that are opened away from home. Dashboards share that origin's storage with each other.

## Storage and local recovery

Native signing keys use platform-protected persistence
(msal-node-extensions): current-user DPAPI on Windows and Secret Service on Linux. Linux
requires an available, unlocked Secret Service; there is no plaintext fallback.
Do not copy these stores to another computer or assume Unix file modes create
Windows ACLs. Keep the data directory in the user's private profile.

The browser stores a non-extractable signing key in IndexedDB. Non-extractable
does not prevent malicious same-origin code from using the key. The browser
profile, privileged browser extensions, OS account and owner's Google account
remain trusted. Use OS screen locks and MFA.
Desk has no separate app-unlock or per-command reauthentication.

Sign-out revokes that browser's enrolment before clearing its local identity. Unsent text and attachments
remain on that browser until removed or site data is cleared; they are not
synced through the directory.

Messages explicitly sent to a starting worker are saved on that computer in
`inputs.sqlite`, not on the authority or broker. Unresolved text and attachment
references remain available to authorized browsers until resolved or discarded.
This store, uploaded files and native Pi history rely on the user's private
profile and filesystem protection; they are not encrypted credential stores.
Host admission can outlive a browser disconnect or revocation. A host restart
retains unresolved input for review but never automatically resends it.

The loopback endpoint remains for local process management and trusted
recovery. `pi-desk open --local` creates a short-lived recovery link; normal
access uses the shared website. Local recovery and process-management
credentials cannot be minted through remote API requests. Host/Origin and
application-version checks apply before ordinary API handling.

Local recovery grants are separate from account enrolments. Revoking one does
not revoke the other. A copied local recovery link grants substantial local
access; keep it private.

## Deployment and incidents

Managed runtimes are built from the configured personal Pi package with its
locked dependencies. `/desk update` uses Pi's own package manager; it does not
accept a source URL from the relay. Source/dependency publishers remain trusted
to execute code as the host user. Runtime content hashes identify snapshots;
they are not publisher signatures or an independent security check.

Authorized users can invoke `/desk` through a normal Pi conversation. Its
restart/stop/login controls require native confirmation, but this does not add
a second security boundary: the same account already has access to process
tools. Native commands call local lifecycle controls; those management HTTP
routes are not exposed by the relay.

- Protect Google, hosting, source and deployment accounts with MFA and
  limited privileges. Disable unused publishing passwords, FTP and debugging.
- Keep deployment metadata and secrets outside the source repository. Public
  bootstrap/configuration and JWKS endpoints intentionally expose origins,
  account/application identifiers and public keys; these are not passwords.
- Persist and back up the authority's directory and signing key privately.
  Do not roll back to a directory backup that restores revoked enrolments.
  Key rotation requires a coordinated cache/connection rollover; a redeploy
  should normally preserve the existing key.
- Run one authority writer and one broker instance; neither implements
  replicated state. Keep the static app separate from both.
- Keep TLS/hostname verification enabled. Use approved proxy and CA settings,
  not network-policy bypasses. Obtain approval before connecting a work PC.

For a lost browser, use a trusted signed-in browser's **Browser access** controls
to remove it. For a lost computer, remove it from **Computers**. Review activity
and exposed credentials if its access may have been used.

If the authority or app publisher may be compromised, do not trust the website
for recovery. `pi-desk stop` from trusted local code stops that computer's host
and workers. Stopping only the broker interrupts remote connections but leaves
native work running. Restore trusted deployments and review Google sessions,
enrolments, browser service workers/site storage and PC credentials before
reconnecting. Revoking one key alone does not prove an attacker has been removed.

The interface escapes model/tool text, and file previews display HTML/SVG as text
rather than executing them. An HTML or SVG file that an agent shows in Work runs in
a sandboxed frame with an opaque origin and no network. Such a page can ask Desk to
keep up to 256 KB for it, to open a web link after a click, and to offer an answer,
which goes to the agent only when the user presses the Send button that Desk draws
outside the frame under the answer's text. Those controls mitigate browser
injection; they do not make model instructions or Pi tools safe to run without
judgment.
