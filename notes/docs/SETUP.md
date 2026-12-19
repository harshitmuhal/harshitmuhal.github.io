# Notes setup and storage rollout

Notes runs at `/admin/notes/` behind the shared `/admin/` Supabase sign-in. The old `/notes/` page redirects there and forwards existing OAuth/magic-link callbacks without losing their parameters. Implementation assets, tests and database scripts remain in `notes/`; a URL change does not rename tables or device caches. [DESIGN.md](DESIGN.md) contains the architecture, data model, API contracts and synchronization flows.

## Shared admin authentication

Before publishing the new routes, update **Supabase → Authentication → URL Configuration**:

- Site URL: `https://harshitmuhal.github.io/admin/`.
- Allowed redirect URLs: `https://harshitmuhal.github.io/admin/**` and, for local development, `http://localhost:8000/admin/**`. These patterns allow the central callback's validated `next` query. Retain the former `/notes/` redirect entries while older emailed links are still in use.

This route change does not require rerunning SQL. Existing SDK auth storage uses the same Supabase project on the same origin, so moving paths does not itself invalidate a session or change account-scoped note caches.

Any account successfully authenticated by the configured Supabase project can open any implemented admin page. There is no client account allowlist or extra admin role. Database RLS remains owner-scoped: sharing access to pages does **not** make one account's notes visible to another account. Configure signup/account restrictions in Supabase as needed.

For a new `/admin/{page}/`, create its static directory/index page using `admin/page-template.html`. Keep the `data-admin-content hidden inert` wrapper and shared `/admin/js/guard.js` module. Initialize private page logic only after the `admin:authenticated` event (and still enforce its data permissions server-side). The Notes page uses the same `AdminAuth` service directly in its existing application lifecycle. The auth regression test inventories admin HTML and rejects new unguarded pages.

GitHub Pages still serves source files publicly and cannot enforce an HTTP authentication boundary. Every deployed private page must include the gate; nonexistent paths remain normal static-host 404s. The gate hides the app until Supabase verifies the session, redirects unauthenticated visitors to central sign-in with a same-origin destination, and locks pages on sign-out/account changes. Cold-loading a protected page requires reaching Supabase Auth for verification; an auth outage does not reveal the device cache. Already-open Notes pages can continue remembering drafts during a cloud data outage. Transient Auth recheck failures retain the already-verified account with a visible warning; rejected sessions and explicit sign-out lock the page.

## Before deploying this version

Apply the storage schema before publishing the per-note frontend. The application switches from a single vault JSON to per-note storage; there is no silent fallback to the old storage after cutover.

1. Make a project backup/snapshot. Finish syncing old browser tabs; preserve any remaining unsaved text.
2. Open **`notes/db/supabase-v2.sql`**, copy the entire current file into **Supabase → SQL Editor**, and run it as `postgres` in the same project as `notes/config.js`.
3. If this is a completely new installation without `notes_vaults`, run the original `notes/db/supabase.sql` once first. Never rerun that original installation script against an existing table.
4. The new script runs in a transaction and can be safely rerun after success. If it reports an error, retain the complete error message. Do not delete tables or disable RLS. If an earlier preparation created `notes_v2_*`, the script deliberately refuses duplicate storage: obtain a dedicated rename migration instead.
5. Run the verification query below, then publish the frontend as a coherent release. Do not call `notes_initialize()` manually while using the old frontend. The new frontend checks the API, then handles authenticated account migration automatically.
6. Smoke-test two browser profiles, cloud-unreachable reload/recovery, note/folder ordering, rich checklists and sign-out clearing before using the upgraded app for important work.

```sql
select
  to_regclass('public.notes_vaults') is not null as legacy_vault_preserved,
  to_regclass('public.note_sync_state') is not null as sync_state_ready,
  to_regclass('public.note_folders') is not null as folders_ready,
  to_regclass('public.notes') is not null as notes_ready,
  to_regclass('public.note_operation_receipts') is not null as retry_receipts_ready,
  to_regprocedure('public.notes_apply(jsonb)') is not null as mutation_api_ready,
  to_regprocedure('public.notes_storage_status()') is not null as version_check_ready,
  to_regprocedure('public.notes_initialize()') is not null as migration_ready;
```

All columns should be `true`. The script only prepares storage; copying happens at the first new-client sign-in for each account. It preserves current note IDs, bodies, rich content, timestamps, folders, order and legacy tasks transactionally. Once migrated, that account's old vault rejects writes from older tabs with an upgrade message. Copy unsaved text before refreshing an old tab.

`notes_vaults` remains a **cutover snapshot, not a live mirror**. After any new-client edits, rollback requires a deliberate reverse migration of server data and pending device drafts. Do not remove the write guard or simply deploy the old client.

## Supabase authentication

1. Create a Supabase project and enable the Email provider in Authentication.
2. Set the Site URL and allowed redirect URLs for `/admin/` as described above; retain production settings when adding localhost.
3. Keep deployment values in `notes/config.js`: `supabaseUrl`, `supabaseKey`, `release`, `posthogToken`, `posthogHost`, `posthogAssetUrl`, and `posthogServiceName`. The Supabase project URL/publishable key and PostHog project token are public browser configuration. Never put a secret/service-role key or personal API key in this file or repository.
4. For a private-only installation, invite/create your own account, then disable **Allow new users to sign up**. Other accounts otherwise have separate private records; they do not get your notes. Keep RLS enabled.
5. Supabase's default email delivery has restrictions/rate limits. Configure custom SMTP for reliable delivery when needed.

### Google sign-in

Enable Google in Supabase Authentication providers. Create a **Web application** OAuth client in Google Auth Platform. Register the exact **Supabase `/auth/v1/callback` URL** shown in the provider settings as its authorized redirect URI—not your `/admin/` or Notes URL. Store the Google client ID/secret in Supabase only.

Google JavaScript origins are `https://harshitmuhal.github.io` and optionally `http://localhost:8000`. The frontend returns through `/admin/` on the current origin and requests `prompt: select_account`, then restores the requested admin path. Sign out first to switch the site's account. Configure consent branding in Google Auth Platform; renaming the Supabase project does not change its hostname. A custom authentication hostname requires a Supabase custom domain.

Google/email remain the authentication methods. Passkeys and a three-day inactivity policy were discussed but are **not implemented**. Supabase persists/refreshes the session using its SDK defaults; dashboard session policies remain independent of polling.

## Device storage and periodic sync

**Remember notes on this device is checked by default.** It stores account/project-scoped metadata, opened note bodies and pending operations in IndexedDB. It does not duplicate auth tokens. Data is not application-encrypted: do not use remembered mode on shared devices. Explicit sign-out clears the account's device stores after confirming any unsynced discard. Authentication expiry retains drafts for the same account to recover on sign-in.

Unchecked mode keeps note data in memory only. If IndexedDB or Web Locks is unavailable, the app surfaces an error instead of silently claiming durability; opt out or use a current browser. If a local commit fails (for example quota), keep the tab open and preserve the editor text until retry succeeds. Browser storage can be evicted/cleared and is not a backup.

Local edits persist before a 600ms debounced cloud push. Visible idle tabs poll every 30 seconds. Hidden tabs do not pull clean cloud metadata; they only attempt pending local writes, and catch up when visible again. Reconnect and safe return-to-tab events trigger sync. Browser suspension or a closed browser can stop timers. A loaded editor can work while the cloud is unreachable, and committed device drafts recover on reload when the page shell is available. Unopened note bodies are unavailable offline. Full offline navigation/page-shell availability is not guaranteed by a service worker.

Each cloud save uploads only one changed note or organization operation. Retried requests use durable UUIDs and server receipts so a lost response does not become a false conflict. Pulls transfer metadata/deletion markers after a durable cursor, not the entire vault. A clean cached body is invalidated when its remote revision advances. No cloud response silently replaces a pending local draft.

Conflicting record chains pause while unrelated notes continue syncing. **Resolve conflicts** can recover affected local note drafts as new notes; the originals stay in the cloud. The confirmation explains that affected folder/delete/order intent uses cloud state. No automatic rich-text merge or last-write-wins overwrite is performed.

## Editor and explorer

The existing single-editor UX remains: rich headings, bold/italic/strike/underline, text colour/highlighting, safe HTTP(S) links, bullet/number/checklists, nesting (Tab/Shift+Tab), folder moves/rename, optional previews, drag ordering and keyboard move actions. Inbox cannot be renamed/deleted. Touch uses a held row to drag; an immediate swipe scrolls. Mobile has a focus-contained sidebar drawer and at least 16px editable fonts. Spell-check marks are disabled in title/body.

Metadata arrives in pages, note content loads on selection, and the explorer renders 100 rows at a time with **Show more notes**. Indexed cloud search retains literal case-insensitive substring matching, including unopened bodies; unavailable cloud search produces an explicit error while local matches remain visible. Remote search results page in batches of 100 via **Show more search results** (offset pagination, not a stable keyset snapshot). See the design's scaling limits before extending this workload.

The status bar shows body character count and edit time, not cloud acknowledgement time. The sync indicator separately reports dirty/device-saved, saving, synced, failed or conflicting state. Theme preference is independent of your account data.

## Development and checks

From the repository root, `python -m http.server 8000 --bind 127.0.0.1`, then visit `http://localhost:8000/admin/notes/` (or `/admin/` to sign in). Auth still requires the configured Supabase project and redirects. Quill 2.0.3 and Supabase JS 2.120.0 are pinned, licensed, self-hosted distributions under `notes/vendor/`; do not reformat those upstream bundles. Internet is required for cloud auth/data, not third-party library CDNs.

```powershell
Set-Location notes
npm ci
npm test
npm run format:check
npm run test:browser
```

Tests use synthetic data, mock authentication and a PostgreSQL-compatible engine; they never access your actual project. The browser check defaults to Edge on Windows. Set `NOTES_BROWSER_CHANNEL` for another installed Playwright-supported channel.

Runtime assets currently use plain URLs without manual cache-version query parameters. After deployment, users may need to reload or clear the browser cache to receive changed assets. A content-hashed production build is tracked as an MVP launch requirement. Retain the upstream library licenses when updating versioned vendor directories. If a stale tab reports a missing export, preserve unsaved text and hard-refresh; do not clear all storage as a first remedy.

All repository files and documentation are public. Do not commit private note backups, tokens, emails or screenshots. See [DESIGN.md](DESIGN.md) for the API/schema details, owner isolation, local-storage privacy and retention/rollback constraints.

## Operations and verification

### PostHog diagnostics

The public token, ingestion host, SDK asset URL, service name, and release label live in `notes/config.js`; telemetry implementation and privacy controls live in `notes/src/observability/`. A personal API key must never be added here. After Supabase verifies the account, diagnostic events use the Supabase user UUID and PostHog's person profile receives that account's verified email. Find a person by email in PostHog to inspect their errors/events. Email is a profile property, not repeated in each error or local log; typed login email is never used for identification. Sign-out/account changes reset attribution, without deleting historical PostHog records.

Email is personal data: disclose its use for product diagnostics in the product privacy notice, restrict PostHog project access, and configure appropriate retention/deletion policies. The integration still excludes note/folder identifiers, contents, search terms, arbitrary errors/stacks and full URLs. Automatic interaction capture, replay, pageviews and console capture remain disabled; person profiles are enabled only for identified users. The outgoing allowlist accepts only the verified email on controlled profile events, not arbitrary event properties. No telemetry control is shown in the Notes UI.

In PostHog **Activity**, filter for `notes.request.failed` and inspect `operation`, `code`, `durationMs`, `timeoutMs`, `requestId`, `online`, `visibility`, `browser`, and `release`. Request failures and uncaught application errors also produce sanitized **Error Tracking** records, grouped by operation/category rather than private error messages. Relevant operations include `notes_get_changes`, `notes_apply`, `notes_search`, `note.load`, `auth.session`, `auth.user`, `auth.email` and `auth.google`. Auth refresh and HTTP status are recorded at the transport layer (`notes.transport.failed` / `notes.transport.finished`).

The same sanitized records are also sent through PostHog **Logs** with service `notes-web`, environment `production` or `development`, and the frontend release as service version. `app.ready` activates the stream; failures use ERROR, recovery uses INFO, and routine lifecycle/request events use DEBUG. Console capture remains disabled. In **Logs**, filter `service.name = notes-web`, then filter attributes such as `event`, `operation`, `code`, `release`, or the linked person. The Logs page can remain on its setup screen until a release containing this code executes and the first structured record is ingested.

`TIMEOUT` means the browser/request deadline expired; HTTP status and PostgreSQL errors remain separate. The deadline is now 30 seconds. `request.started` and `request.failed/finished` use a local random correlation ID; a successful subsequent request produces `request.recovered`. Resource timings such as `dnsMs` appear only when the browser exposes them—`timing: unavailable` is common for cross-origin Supabase requests. Do not infer the network cause solely from the timeout banner.

If PostHog shows `auth.refresh` timing out, followed by `notes_get_changes` with HTTP 401 and database code `42501`, the exact cause is authentication loss: PostgREST evaluated that request as `anon`, whose lack of EXECUTE permission is expected. It is not evidence that the `authenticated` grant is missing. The client classifies this sequence as `AUTH`, pauses sync, preserves device drafts, and resumes after a verified token refresh. A permission diagnosis requires HTTP 403/42501 or a direct `has_function_privilege` check.

The latest 50 events also remain in **DevTools → Application → Local Storage → `hm-notes-diagnostics`**, separately for localhost and production. Legacy log descriptions are removed on reading/writing with the new logger. Ad blockers, offline devices or a failed PostHog loader can prevent remote delivery; saving must still work. Remote events are deduplicated and capped, so neither PostHog nor the local ring is an exhaustive audit log. Earlier browser events are not backfilled automatically. No claim is made that data has reached the live PostHog dashboard merely because local integration tests passed.

Browser tests intercept the PostHog SDK/ingestion for verification and block other non-local traffic. Tests verify the authenticated UUID on errors and the verified email on its controlled profile event, while synthetic note contents, callback tokens and arbitrary email fields are excluded. Local logs remain identity-free. Account switching/sign-out tests verify identity isolation, and a handled sync timeout/recovery is reproduced. A one-off compatibility check against the actual public SDK can be performed with ingestion intercepted; never run error/load tests against production Supabase to generate telemetry.

### Critical: stale-write retry loops on PostgREST 14

The original per-note migration incorrectly raised SQLSTATE `40001` for application revision conflicts. [Supabase documents that PostgREST 14 can retry these exceptions indefinitely on the server](https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b), even after the browser disconnects. Rapid repeated “Note changed on another device” logs and high CPU are consistent with this failure. Stopping a local preview or closing tabs does not stop an already-looping server backend.

1. Preserve local drafts and close Notes tabs to avoid starting more stale writes.
2. Run the entire **`notes/db/supabase-conflict-hotfix.sql`** in SQL Editor as `postgres`. It transactionally replaces only the five mutation helpers' conflict SQLSTATE with `PT409` (HTTP 409), preserving their definitions, privileges and all note data. It is repeatable. Its verification output must show five rows, each with `unsafe_serialization_error = false` and `http_conflict_error = true`.
3. Existing loops must then be stopped independently. In Postgres logs find each repeated error's `process_id`. Match it to a current `pg_stat_activity.pid` for the expected `authenticator` backend and Notes operation before terminating that **specific PID** with `select pg_terminate_backend(<confirmed_pid>);`. Do not terminate arbitrary or all database connections. Alternatively, the dashboard's project restart clears looping backends but interrupts connections.
4. Confirm new conflict logs no longer repeat and recent CPU drops. Publish the frontend conflict/scheduler fixes, then refresh older tabs. Do not clear IndexedDB as a workaround: it can contain unsynced drafts.

Fresh installations should use the corrected `notes/db/supabase-v2.sql`, which already emits `PT409`. That full migration need not be rerun just for this hotfix. Client-side backoff is a separate safeguard and cannot interrupt server-side retries already in progress. Browser regression tests explicitly block non-local HTTP requests; database tests use local PGlite and synthetic data.

For slow sign-in, distinguish page download, DNS/connection setup, Supabase `/auth/v1/authorize`, Google's page, and the final Auth verification in browser DevTools Network timing. A long DNS phase is a browser/network resolver issue, not evidence of slow application code or database queries. Check VPN/proxy/secure-DNS settings with the network administrator; do not hard-code a Supabase IP or disable TLS verification in the application. The public login avoids a duplicate user-verification request; the protected destination still verifies identity before revealing data.

Keep tombstones and operation receipts until a retention/rebootstrap protocol is implemented. Monitor database/index size, receipt growth, per-account write contention, slow substring queries (especially fewer than three characters), request latency/error rates and unsynced/conflict status. Never log private note bodies or tokens; the verified email is restricted to the controlled PostHog profile update described above.

For rollout verification, use two browser profiles: edit unrelated notes concurrently, then edit the same note and recover the conflict. Simulate cloud connectivity loss and reload, verify draft recovery/retry, and check deletion, folder moves, ordering and sign-out clearing across profiles. SQL tests use a PostgreSQL-compatible engine with mock auth roles; verify permissions against the hosted Supabase project separately.

The automated checks cover legacy preservation, owner isolation, mutation permissions, idempotent retries, revision conflicts, atomic cursor commits, tombstones, substring escaping, IndexedDB recovery, quota failures, slow-network durability, folder dependencies, multi-tab coordination, scheduler lifecycle, real Quill editing and mobile layout. Browser test helpers are bounded and close at completion.
