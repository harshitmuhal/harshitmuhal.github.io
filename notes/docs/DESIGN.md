# Notes: technical architecture

## Scope and design goals

Notes is a static browser application with a layered application model, per-note PostgreSQL persistence, a durable local outbox and incremental synchronization. Supabase provides authentication and the database API; IndexedDB provides account-scoped device persistence.

The Notes route is `/admin/notes/`. Central sign-in at `/admin/` shares one Supabase session service with other admin pages; `/notes/` is a compatibility redirect. Route locations are independent of implementation assets and persistence namespaces.

Goals: bound content transfer to the note being opened/edited; preserve rich content and organization; survive cloud failures and lost acknowledgements; recover committed local drafts after reload; isolate users and devices; avoid silent last-write-wins; keep the existing static GitHub Pages deployment. No application server or service-role key is added.

Non-goals: simultaneous collaborative editing/CRDT merging, end-to-end encryption, biometric sign-in, a new session timeout, a full offline service worker, or guaranteed background execution after the browser is suspended/closed.

## Components and dependency direction

```mermaid
flowchart TD
  UI[app.js: screen orchestration and auth lifecycle] --> VIEW[UI controllers: sidebar, editor toolbar, reorder]
  UI --> NM[NotesManager: use cases and materialized view]
  UI --> AUTH[AdminAuth: shared session verification]
  AUTH --> ID[Supabase Auth]
  UI --> SC[SyncCoordinator: scheduling and retry]
  SC --> NM
  NM --> DR[DeviceRepo: IndexedDB or explicit memory mode]
  NM --> SQL[SQLRepo: database gateway]
  SQL --> SB[Supabase Auth + PostgREST RPC]
  SB --> PG[(PostgreSQL: owner RLS, CAS, receipts)]
  DR --> IDB[(Per-project, per-account IndexedDB)]
```

| Component | Responsibilities | Must not do |
| --- | --- | --- |
| `src/app.js` | Own screen-level state, render explorer/editor data, route commands, protect async selections, coordinate login/logout and recovery messages | Call database tables/RPCs, duplicate cohesive UI-controller behavior, or mutate manager records directly |
| `src/ui/editor-toolbar.js` | Own Quill setup, formatting controls, links, colour palettes and accessible checklist interaction | Persist notes, own selected-note state, or call repositories |
| `src/ui/sidebar.js` | Own responsive sidebar state, focus containment and sidebar keyboard behavior | Read or mutate note data |
| `admin/js/auth.js` | Shared SDK instance, server-verified session, safe internal return destinations, Google/email sign-in methods | Treat route access as permission to another account's data |
| `admin/js/login.js`, `admin/js/guard.js` | Central sign-in UI and generic hidden-content gate for admin pages | Add a separate account allowlist or expose private page logic before authentication |
| `NotesManager` | Create/edit/delete/reorder use cases; coalesce causal outbox entries; project server records plus pending local intent; load content lazily; reconcile acknowledgements, changes and conflicts | Access DOM or Supabase transport directly |
| `SQLRepo` | Sole Supabase database boundary; named RPC/query parameters; typed errors; content/protocol checks; 30-second transport deadlines when supported by the Supabase query builder | Own UI state or silently substitute empty data on failure |
| `DeviceRepo` | Atomic local records/outbox/cursor commits; database lifecycle; explicit account cache clearing | Make network requests or decide conflict policy |
| `SyncCoordinator` | 600ms debounced push; periodic foreground/background sync; reconnect/visibility triggers; capped exponential retry with jitter; stop/session lifecycle | Perform database operations itself |
| `src/domain/content.js` | Rich-text whitelist, plain-text projection, legacy text conversion | Accept arbitrary HTML/embeds |
| `src/domain/organization.js`, `src/ui/reorder.js` | Ordering helpers and pointer/keyboard UX | Persist to cloud directly |
| `src/domain/errors.js` | Typed application errors and PostgreSQL/PostgREST mapping | Hide errors |
| `src/legacy/vault.js` | Retained legacy implementation and regression coverage for the pre-cutover format | Be imported by the new runtime |

Repositories are injected into the manager; clocks/events are injected into the coordinator. This is a repository/service/controller design, not an ORM or an inheritance hierarchy. Runtime modules are plain ES modules; dev dependencies are confined to tests/formatting.

The repository layout follows those boundaries: `notes/src/` contains runtime
code, `notes/tests/` contains unit/integration checks, `notes/db/` contains SQL,
and `notes/docs/` contains architecture and operations documentation.
`notes/config.js` is the only deployment-value file. UI behavior is extracted
only when it forms a cohesive controller with explicit callbacks; screen-level
rendering stays in `app.js` while it shares the same selection and store state.

## Shared authentication boundary

Admin page access requires a Supabase session and a successful server-side `getUser()` verification. Any account accepted by the configured Auth project is eligible; there is no additional application role or user-ID allowlist. The shared client uses the same project/origin auth storage across paths.

The public sign-in page uses session presence only as a routing hint and enables its controls without waiting for a user-verification request. It delegates verification to the destination's gate instead of verifying once before navigation and again after navigation. A cached or forged session hint can trigger navigation but cannot reveal protected content without that destination's server verification. Login pages reached after verification failure do not automatically follow stored-session hints, preventing redirect loops.

Protected HTML starts with app content hidden (and, for generic pages, inert). Notes waits for `AdminAuth.requireSession()` before opening the device cache or loading data. The generic gate emits `admin:authenticated` before private page logic can initialize. Session loss or an account change hides protected content and returns to central sign-in. A verification failure remains on the login screen rather than repeatedly bouncing between login and the protected page.

A transient network/timeout/server failure during revalidation of an already-open page retains only that page's previously verified, same-account identity and surfaces a connection warning. It does not admit a new identity or unlock a cold-loaded page. Explicit sign-out and definitive authentication rejection lock the page. Event versioning prevents a slow verification from restoring an older session after a newer sign-out event.

Requested destinations must remain on the same origin under `/admin/`, excluding the login page itself. Authentication credential parameters/fragments are stripped from return destinations; legacy callback credentials are forwarded only to the central callback processor. Google/email callbacks return through that processor before navigation to the requested page.

This is a browser UI gate, not HTTP-level protection for static source. Database RLS and authenticated APIs remain the independent security boundary for private data. Cold-opening a protected page requires contacting Auth; an already-open editor can retain pending drafts while the data API is unreachable. The login gate does not erase durable drafts on verification failure.

## Data model

```mermaid
erDiagram
  AUTH_USERS ||--o| NOTE_SYNC_STATE : owns
  AUTH_USERS ||--o| NOTES_VAULTS : legacy_snapshot
  NOTE_SYNC_STATE ||--o{ NOTE_FOLDERS : owns
  NOTE_SYNC_STATE ||--o{ NOTES : owns
  NOTE_SYNC_STATE ||--o{ NOTE_OPERATION_RECEIPTS : owns
  NOTE_FOLDERS ||--o{ NOTES : contains
  NOTE_SYNC_STATE {
    uuid user_id PK
    bigint revision
    boolean initialized
    integer legacy_revision
    timestamptz initialized_at
  }
  NOTE_FOLDERS {
    uuid user_id PK
    text id PK
    text name
    bigint sort_key
    bigint revision
    timestamptz changed_at
    timestamptz deleted_at
  }
  NOTES {
    uuid user_id PK
    text id PK
    text folder_id FK
    text title
    text body
    jsonb content
    bigint sort_key
    timestamptz updated_at
    bigint revision
    timestamptz changed_at
    timestamptz deleted_at
    text preview
    integer character_count
  }
  NOTE_OPERATION_RECEIPTS {
    uuid user_id PK
    uuid operation_id PK
    text request_hash
    jsonb response
    timestamptz created_at
  }
```

- Keys are composite `(user_id, id)` so one account cannot reference another account's folder. Entity IDs are text to preserve existing IDs, including `inbox`; new IDs are random UUID strings.
- `content` is Quill Delta JSON or SQL `NULL` for an unmigrated plain-text note. `body` is its searchable plain text; the required final Quill newline is omitted. Client validation checks the supported formats; the write RPC checks that the body matches string inserts. No executable HTML is stored or evaluated by the editor.
- `preview` (first 100 text characters) and `character_count` are stored generated columns. Metadata fetches exclude full `body`/`content`.
- `updated_at` is the note's edit time (server time on cloud saves); migrated timestamps are preserved. Pending local edits show their device timestamp until acknowledged. `changed_at` is server mutation time. **Neither timestamp is a sync cursor.**
- Each successful row mutation obtains a revision by locking/updating its owner's `note_sync_state` row. This serializes commits per account, not across all accounts. A bare global sequence would allow a later commit to pass an earlier uncommitted revision and lose changes during polling.
- `sort_key = NULL` on notes means unpositioned/newest-first, ahead of manually positioned notes. Folders always have a rank. The client sends only changed ranks, in batches of at most 5,000; a large reorder is not atomic across batches. Normal note saves do not upload the ordering list.
- Soft deletion retains tombstones. Folder deletion transactionally marks the folder deleted and moves its live notes to Inbox. Inbox cannot be renamed or deleted.
- Indexes cover owner/revision, owner/folder/order, owner/global order (explicit `NULLS FIRST`), and a `pg_trgm` GIN expression for literal, case-insensitive substring search. `%`, `_`, and backslashes in queries are escaped, not treated as wildcards.

## Database API

All calls use a normal authenticated Supabase browser client. RLS limits reads to `auth.uid()`. There are **no browser write grants on tables**. Mutation RPCs derive ownership from `auth.uid()`; they never accept a caller-supplied owner ID. Internal helpers have an empty `search_path`, fully qualified object references, and no client EXECUTE privileges.

| Public endpoint | Input | Result / behavior |
| --- | --- | --- |
| `notes_storage_status()` | none | `{apiVersion: 2, initialized}`; checks compatibility before cutover |
| `notes_initialize()` | none | `{revision, legacyRevision}`; idempotent, transactional migration of the signed-in account |
| `notes_get_changes(p_after, p_limit)` | nonnegative cursor, page size 1–500 (client uses 200) | `{changes, cursor, hasMore}`; metadata and tombstones only |
| `notes_apply(p_operation)` | `{id: UUID, kind, args}` | `{records: [affected metadata...]}`; idempotent mutation receipt |
| `notes_search(p_query, p_limit, p_offset)` | literal substring <=500 chars; limit <=200 | Metadata-only search hits, ordered by latest edit then ID |
| `notes` table SELECT | `id` and `deleted_at IS NULL`, under RLS | One complete note body/content on demand |

Mutation operation contracts:

| `kind` | `args` |
| --- | --- |
| `saveNote` | `id, revision, folderId, title, body, content` |
| `deleteNote` | `id, revision` |
| `saveFolder` | `id, revision, name, sortKey` |
| `deleteFolder` | `id, revision` |
| `reorderNotes`, `reorderFolders` | `items: [{id, revision, sortKey}]` |

`revision: 0` means create, never overwrite. All edits/deletes/reorders use compare-and-swap against the expected per-record revision. A stale record raises `PT409`, which PostgREST returns as HTTP 409. Application conflicts must not use PostgreSQL's `40001` serialization-failure code: PostgREST 14 can retry that code indefinitely on the server. `SQLRepo` normalizes `PT409` into the application's existing actionable-conflict category; the manager persists the conflict and pauses that operation chain. Missing folders (`23503`), duplicate names (`23505`), and invalid operations remain explicit failures. Helper functions `notes_save`, `notes_delete`, `note_folders_save`, `note_folders_delete`, `notes_reorder` implement mutations but are **not directly executable by authenticated clients**; they are called inside `notes_apply`.

The immutable operation UUID is persisted **before** transmission. `notes_apply` locks the owner, checks `(user_id, operation_id)`, verifies a SHA-256 fingerprint of the complete operation, and either returns the stored acknowledgement or performs the mutation and saves its receipt in the same transaction. Reusing an ID with different arguments is rejected. This makes a retry after a lost HTTP response safe. Reorder acknowledgements include every changed revision; folder-deletion acknowledgements also include moved notes. Acknowledgements never advance the pull cursor.

## Local data and durability

Remembering notes is **on by default**, with a sign-in checkbox to opt out. The preference is in localStorage. Actual note content is not put in localStorage: it lives in an IndexedDB database named from the Supabase project hostname and authenticated user ID. No access tokens are copied into this database.

| IndexedDB store | Contents |
| --- | --- |
| `state` | `cursor`, `sequence`, `initialized`, `hasMore`, cache `epoch` |
| `records` | Server metadata keyed by `kind:id`, plus bodies for opened notes |
| `operations` | FIFO intent log: UUID, kind, arguments, sequence, local timestamp, attempted/conflict flags |

The visible model is **server records + pending local intent**, not a mutable copy of every remote note. Metadata changes can therefore be applied while keeping a local draft intact. New remote note revisions invalidate clean cached bodies. Tombstones remove clean entries from the visible projection, not from the change history.

Local changes are committed before reporting “Saved on device · awaiting sync.” Contiguous unattempted saves to the same entity are coalesced only at the queue tail, so creating a folder remains before a dependent note move. An attempted operation is immutable; further typing goes into a subsequent operation. Cloud acknowledgements rebase only not-yet-attempted dependent operations onto revisions produced by that acknowledged mutation.

Two locks serve different purposes:

- A short per-account local Web Lock protects IndexedDB commits and the materialized view. A sequence check reloads changes made by another tab. BroadcastChannel signals cache updates.
- A separate per-account sync Web Lock allows only one tab to transmit the outbox at a time. **No network request holds the local lock.** Typing remains durably persistable during a stalled upload/download.

The current browser must support secure-context IndexedDB and Web Locks for remembered mode. If storage is unavailable or full, show an explicit error and keep the editor text in memory; do not claim it was saved. The latest editor snapshot is retained in memory for retry, and navigation warns while local work is outstanding. Memory-only mode is an explicit opt-out, not a silent fallback. Browser storage can still be evicted, cleared by the user, or lost with the device; it is not a backup. A complete first visit or fully offline page-shell launch is not guaranteed. Only previously opened bodies are available offline.

Private notes in IndexedDB are not application-encrypted. Same-origin JavaScript and someone with access to the browser profile can read them. Explicit sign-out confirms before discarding pending changes and clears that account's device stores. Clearing rotates the cache epoch; older tabs reject further local writes or acknowledgements rather than repopulating cleared data. Authentication expiry retains drafts for the same account to recover after reauthentication; it does not erase pending work. Other accounts use separate databases and cannot receive the previous account's in-memory view.

## Flows

### Startup / migration / lazy load

```mermaid
sequenceDiagram
  participant UI
  participant M as NotesManager
  participant D as DeviceRepo
  participant R as SQLRepo
  participant P as PostgreSQL
  UI->>M: open authenticated account
  M->>D: restore metadata, opened bodies, outbox, cursor
  D-->>UI: cached view available
  M->>R: check API / initialize if needed
  R->>P: lock legacy row; copy latest vault once
  P->>P: retain legacy snapshot; guard old writes
  M->>R: changes(cursor, 200)
  M->>D: atomically persist page + cursor
  M-->>UI: first metadata page
  Note over M,R: Remaining pages catch up in background
  UI->>M: open selected note
  M->>R: fetch body only if not cached
  M->>D: cache validated body
  M-->>UI: Quill content; stale-selection guard
```

### Edit / outbox / cloud acknowledgement

```mermaid
sequenceDiagram
  participant UI
  participant M as NotesManager
  participant D as IndexedDB
  participant R as SQLRepo
  participant P as PostgreSQL
  UI->>M: edit note
  M->>D: atomic durable operation commit
  M-->>UI: saved on device, awaiting cloud
  Note over M,R: Autosave debounce 600 ms
  M->>D: mark operation attempted (immutable)
  M->>R: apply(operation UUID, expected revision)
  R->>P: lock owner; receipt lookup; CAS mutation
  P->>P: commit mutation + receipt together
  P-->>M: affected metadata/revisions
  M->>D: ack records + rebase queued successors + remove op
  Note over M,P: Lost reply? Replay same UUID and payload
  M->>R: pull metadata since durable cursor
  M->>D: page + cursor in same transaction
```

### Conflict / failure handling

```mermaid
flowchart TD
  SEND[Send durable operation] --> RESULT{Result}
  RESULT -->|acknowledged or receipt replay| COMMIT[Persist ack and remove operation]
  RESULT -->|network or timeout| RETRY[Keep attempted operation; retry with backoff]
  RESULT -->|stale revision or invalid dependency| BLOCK[Persist per-entity conflict]
  BLOCK --> INDEPENDENT[Continue unrelated operations]
  BLOCK --> USER[User resolves affected draft chain]
  USER --> COPY[Recover note drafts under new IDs]
  USER --> CLOUD[Use cloud for affected folder/delete/order intent]
  COPY --> COMMITLOCAL[Atomically replace affected operations]
  CLOUD --> COMMITLOCAL
```

Conflicts do not overwrite remote content automatically. The UI offers recovery as **new note copies**, leaving the original remote notes untouched. Only conflicted operations and their transitive dependents are replaced; unrelated pending operations are retained. The confirmation explicitly explains that affected folder/delete/order actions use cloud state. Draft replacement and outbox removal are one local transaction, not a delete-then-copy crash window.

## Sync schedule and bounds

- Autosave attempts after 600ms without a new edit; local persistence occurs earlier.
- Visible tab: check every 30 seconds; avoid idle editor refresh while the user is editing.
- Hidden tabs do not perform clean metadata polling. A hidden tab only attempts cloud work when durable local operations are pending. Returning to a visible tab performs the catch-up check. This avoids starting token refreshes and reads in a browser-suspended background page.
- Reconnect: retry pending work / catch up. Hiding a tab flushes dirty work; returning checks for updates when safe.
- Initial metadata transfer: one 200-record page makes the app usable, then background catch-up. Later cycles process at most 50 pages/200 operations before yielding; further work remains durably queued. Bodies are fetched only on open. Explorer DOM starts at 100 rows, with **Show more notes** adding 100 at a time.
- Recoverable failures: exponential retry from roughly 2 seconds to 60 seconds plus up to 25% jitter. Schema/session/permission failures pause scheduled retry rather than looping forever. Existing UI retry remains explicit.
- Successful catch-up can schedule another cycle after 250ms only when the cursor advanced and more metadata remains. Catch-up never overrides an explicit retry delay. A tab that cannot acquire the sync lock returns to its normal polling interval rather than spinning.
- HTTP cancellation is requested after 30 seconds for Supabase builders that support AbortSignal. Browser suspension can delay timers; polling cannot run with a closed page/browser and is not an authentication/session lifetime policy.

## Diagnostics and telemetry boundary

`request-diagnostics.js` instruments SDK operations separately from HTTP transport. `request.started`, `request.finished`, `request.failed` and `request.recovered` describe a complete SDK operation, including SDK retries, with a random request ID. `transport.finished` / `transport.failed` describe individual HTTP responses or fetch failures, including token refresh. These layers distinguish a slow/failed request from an application conflict; they do not retry requests themselves.

`diagnostic-event.js` is a strict shared schema for local and remote diagnostic metadata. Allowed fields are event/operation names, release, UTC time, random request ID, known error category, numeric status/duration/timeout, online/visibility state, coarse browser family and recognized source-module/line numbers. Arbitrary error descriptions, stacks, note/folder IDs, titles, bodies, search queries, URLs and credentials are excluded. Account identity is attached separately by the verified-session layer, never taken from event payloads or email form input. Local diagnostic records remain free of emails and account IDs. SQLSTATE remains distinguishable from a browser timeout. Browser DNS/connect/TTFB timing is included only when exposed by the Resource Timing API; cross-origin timing is normally redacted, so `timing: unavailable` is not evidence that DNS is fast.

`diagnostics.js` retains the last 50 sanitized events in the browser's `hm-notes-diagnostics` localStorage key, with a memory fallback. It also reports selected uncaught errors, unhandled rejections and online/offline transitions. There is no Diagnostics UI and raw console output is not uploaded.

`posthog.js` retains the wizard's public project token and US ingestion region, but uses an asynchronous, best-effort SDK loader. It never waits on SDK loading, event ingestion or acknowledgements before saving notes. The pending telemetry queue is bounded at 50 entries; SDK load failure/timeout disables further attempts for that page. Repeated event/operation/category combinations are sampled at most once per five seconds, with a 60-event-per-minute page budget. Telemetry is therefore diagnostic coverage, not a complete audit trail.

PostHog receives manual `notes.*` diagnostic events and sanitized `captureException()` records for request/transport failures and uncaught application errors. An outgoing `before_send` allowlist rebuilds both payload types, removing automatic SDK enrichment while retaining required public project token, UUID and event timestamp metadata. Before authentication, identity is a random in-memory page identifier. After `AdminAuth` accepts a server-verified session, the Supabase user UUID becomes `distinct_id` and `identify()` attaches the verified email once as a person property. Repeated verification of an unchanged identity does not resend profile updates. Email is not repeated in each diagnostic/exception record or local log.

The same allowlisted entry is emitted through PostHog's structured Logs API (`posthog.logger`) under service `notes-web`; console capture remains disabled. Severity is derived from the diagnostic event category, and attributes never bypass `sanitizeDiagnostic`. Logs inherit the SDK's verified person/session association but do not carry the email as an explicit log attribute.

Identity and SDK state reset on sign-out, definitive session rejection and account switching. An identity epoch drops delayed old-account emissions and startup telemetry still awaiting SDK initialization, preventing reassignment to a newly signed-in account. Already-built SDK batches retain their original attribution. A same-account transient auth outage preserves the previously verified identity. These in-memory resets do not erase historical PostHog profiles or events.

Autocapture, replay, pageview/pageleave, console capture, heatmaps, surveys and feature flags remain disabled. Person processing is allowed only for identified users, and only the verified `email` property is permitted through the profile-event boundary. The provider/CDN still receives the network connection; masking event IP properties is not anonymity from the network operator.

Only the error banner marked as transient is cleared by background recovery. Conflict and other actionable validation errors are not intentionally cleared by an unrelated successful polling cycle. A friendly timeout message does not claim that a memory-only or failed device draft has already been durably saved.

An HTTP 401 takes precedence over PostgreSQL's accompanying `42501`: the request reached PostgREST without a usable authenticated JWT, so it is classified as `AUTH`, not as a missing SQL grant. Sync pauses instead of retrying against the `anon` role. A later verified `TOKEN_REFRESHED` event restarts the coordinator and performs an immediate catch-up. A `42501` returned as HTTP 403 while authenticated remains a schema/grant error. This distinction prevents a transient refresh failure from being misdiagnosed as database permissions.

## Consistency and retention invariants

| Invariant | Mechanism |
| --- | --- |
| A stale device cannot overwrite a newer record silently | Per-record compare-and-swap revisions |
| A committed write can be retried after a lost response | Immutable operation UUID, request fingerprint and transactional receipt |
| A durable cursor cannot skip unapplied records | Metadata page and cursor committed in the same IndexedDB transaction |
| Slow cloud requests cannot block local draft persistence | Separate network and local-durability locks |
| Conflict recovery cannot lose a draft between deletion and copying | Atomic outbox replacement for the affected dependency chain |
| Cleared device data cannot be restored by a stale tab's acknowledgement | Cache epoch validation |
| Account data cannot cross user boundaries | Composite ownership keys, database RLS and separate device namespaces |

Tombstones and operation receipts have no automatic expiry. Removing either without a retry horizon and client rebootstrap protocol would invalidate incremental-sync or idempotency guarantees. A future compaction design must identify clients whose cursors/operations are too old and require an explicit full resync.

The legacy `notes_vaults` row is a cutover snapshot, not a live mirror. Initialization preserves note IDs, rich deltas, plain notes, tasks, ordering and timestamps transactionally, then rejects legacy writes for that account. Later per-note edits are authoritative only in the new tables and pending device operations.

## Scalability and tradeoffs

This is a single-user-per-vault design: writes serialize per account, while unrelated accounts proceed independently. Note bodies transfer only on open or edit; synchronization transfers changed metadata rather than complete vaults.

A first catch-up eventually downloads all metadata, and the in-memory view grows with the note count. View sorting requires O(N log N) work; broad searches can return many IDs. A large manual reorder may rebalance many ranks, and a large folder deletion moves all children in one transaction. These are explicit scale boundaries, not claims of unlimited throughput.

Further scaling can introduce server-paged metadata with stable keyset cursors, sparse-rank rebalancing and cursor-aware compaction. These extensions must preserve the consistency invariants above. In particular, compaction must not silently discard changes needed by sleeping clients, and rebalancing must retain revision conflict detection.
