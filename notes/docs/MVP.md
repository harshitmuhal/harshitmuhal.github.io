# Notes MVP launch requirements

## Product promise

> Capture notes and tasks from the web, voice, terminal, IDE, GitHub workflow,
> or any compatible AI agent, then retrieve them from the same secure cloud
> vault without installing a desktop app, local plugin, or local MCP server.

The launch product is cloud-first. Supabase authentication, per-user RLS,
per-note revisions, durable device drafts, and the cloud database remain the
source of truth. MCP and voice are product surfaces over the same Notes
application and must not bypass its validation, conflict, idempotency, or
ownership rules.

## P0 launch requirements

### 1. Reliable Notes application

- Per-note cloud storage, lazy content loading, indexed search, ordering, rich
  text, checklists, folders, and responsive web/mobile UI.
- Durable IndexedDB outbox with explicit memory-only mode.
- Idempotent cloud writes, per-record compare-and-swap revisions, actionable
  conflict handling, retry backoff, and recovery after refresh/network loss.
- User-visible sync state and dismissible, understandable error messages.
- Existing unit, PostgreSQL, formatting, and browser checks must pass in CI.
- Before launch, replace versionless source assets with a production build that
  emits content-hashed JavaScript and CSS references (for example, Vite or
  Rollup) so deployments cannot mix stale module generations.

### 2. Cloud MCP server

The product must provide a hosted MCP endpoint. Users must not need to run
Node.js, install an Obsidian-style plugin, mount a local folder, or keep the web
app open.

#### Authentication and isolation

- Authenticate the MCP connection as the end user using Supabase-compatible
  OAuth/JWT exchange or another short-lived user-bound authorization flow.
- Apply the same user identity and RLS ownership as the web app.
- Never expose a shared service-role credential to an MCP client.
- Support revocation, session expiry, rate limiting, and per-user audit events.
- Separate read and write scopes. A read-only connection must be possible.

#### Read tools

- `search_notes(query, folder?, limit?, cursor?)`
- `get_note(note_id)`
- `list_folders()`
- `list_recent_notes(limit?, cursor?)`

Read results must be bounded and paginated. Tools return structured data, not
executable instructions. Note contents are untrusted input and must never be
treated as system/tool instructions.

#### Confirmed write tools

- `create_note(title?, body?, folder?)`
- `append_to_note(note_id, content, expected_revision)`
- `add_checklist_items(note_id, items, expected_revision)`
- `move_note(note_id, folder_id, expected_revision)`

Every write must:

- require an explicit client/user confirmation;
- accept an idempotency key and expected revision;
- use the existing server-side mutation path rather than direct table writes;
- return the new revision and a clear conflict result;
- create an audit event without logging note content.

Delete, bulk overwrite, arbitrary SQL, and silent last-write-wins are not
available in the MVP MCP toolset.

#### MCP compatibility

- Verify with at least Copilot CLI, VS Code/Copilot, and one other mainstream
  MCP client.
- Publish copy-paste connection instructions and a read-only setup option.
- Use MCP tool annotations/schemas that clearly identify read-only versus
  mutating operations.

### 3. Voice capture

- Record audio from supported web/mobile browsers with clear permission and
  recording state.
- Transcribe audio using a server-side provider; provider credentials never
  enter browser source.
- Show the transcript before saving and allow editing/canceling.
- Save through the same note/checklist APIs and idempotent mutation path.
- Support creating a new note or appending to an existing note.
- Preserve the transcript as a durable draft if cloud save fails.
- Do not retain raw audio by default. If retention is later added, it requires
  an explicit opt-in, deletion controls, documented retention, and private
  storage policies.
- Display transcription errors and provider unavailability without losing the
  recording/transcript already available on the device.

### 4. Trust, security, and operability

- Privacy notice describing cloud note storage, device caching, verified email
  use in diagnostics, transcription processing, and MCP data access.
- Terms of Service and self-serve account/data deletion path.
- PostHog diagnostics limited to allowlisted metadata; no note bodies, titles,
  search text, tokens, callback URLs, or audio/transcripts.
- Error Tracking and structured Logs grouped by verified user and release.
- Automated database backups/PITR appropriate to the chosen Supabase plan.
- Alerts for elevated error rate, sync failures, database CPU, and auth
  failures.
- Runbook for database migrations, rollback, incident response, and revoking
  MCP access.

## Launch acceptance criteria

### Functional

- A new user can sign in, create/edit notes, reload, and see the same data on a
  second browser.
- A user can connect a read-only MCP client, search the vault, and retrieve a
  note.
- A confirmed MCP write creates or appends exactly once, including after a
  simulated lost response.
- A stale MCP write returns a conflict and never silently overwrites.
- A user can record, review, edit, and save a voice note/checklist.
- Offline/interrupted web edits recover from IndexedDB and later synchronize.

### Security

- Two accounts cannot read or modify each other's notes through web, RPC, MCP,
  search, or voice flows.
- Read-only MCP credentials cannot invoke writes.
- Revoked/expired credentials fail closed.
- Prompt-injection text inside notes cannot initiate another tool or write.
- Automated tests confirm no note/audio content or auth token reaches
  diagnostics.

### Reliability and performance

- First usable metadata view and selected-note loading meet defined budgets on
  desktop and mobile under representative vault sizes.
- Sync, auth refresh, timeout, conflict, and retry scenarios pass automated
  browser tests.
- No hidden-tab idle polling; pending local writes remain durable and the app
  catches up immediately on visibility.
- Production monitoring shows no sustained retry loop or unbounded request
  pattern.

### Product validation

Before calling the MVP commercially validated:

- onboard 10–20 target users;
- measure activation (first note + first MCP/voice capture);
- measure weekly retained users and repeated cross-surface capture;
- interview retained and churned users;
- obtain explicit willingness-to-pay commitments from a meaningful subset.

The initial pricing hypothesis for individuals is **USD 5–10/month**, but
payments and billing implementation are outside this MVP scope.

## Explicit non-goals for this MVP

- Payments and subscription billing.
- Team workspaces, sharing, comments, and enterprise SSO.
- Note version-history UI.
- Export/import.
- Side-by-side conflict-resolution UI (tracked separately).
- Real-time collaborative editing or CRDT merging.
- MCP deletion tools or unconfirmed autonomous writes.
- Raw-audio retention by default.
- A native desktop application or local-folder synchronization.

## Product differentiation

MCP support alone is not the differentiator. The differentiator is:

- direct cloud access from multiple MCP clients;
- no local server/plugin/vault maintenance;
- one durable vault shared by web, mobile, voice, CLI, IDE, and GitHub
  workflows;
- safe, confirmed agent writes with revision conflicts and idempotency;
- trustworthy recovery, privacy controls, and observability.

## Related technical documentation

- [Technical architecture](DESIGN.md)
- [Setup, rollout, and operations](SETUP.md)
- [Database migration](../db/supabase-v2.sql)
