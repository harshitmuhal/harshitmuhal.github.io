# Enable private notes sync

The `/notes/` page is a static GitHub Pages page. Supabase provides email sign-in and a private database; GitHub Pages needs no server or build step.

When releasing frontend changes, bump the shared `?v=` release identifier on the stylesheet and module entry in `notes/index.html` and the module imports in `notes/app.js` and `notes/vault.js`. Keep these versions identical so browsers cannot combine cached, incompatible modules. If an older tab reports a missing module export, hard-refresh with Ctrl+Shift+R; do not clear site storage or delete cloud notes to resolve it.

Startup assets are self-hosted: `notes/vendor/quill-2.0.3/` contains the unmodified Quill browser bundle/core CSS and BSD-3-Clause notices, and `notes/vendor/supabase-js-2.120.0/` contains the unmodified Supabase UMD browser bundle and MIT license. These pin the versions previously served through jsDelivr and avoid a separate CDN connection or mutable SDK alias during sign-in. Keep the upstream license notices and update the versioned directory and HTML paths together when upgrading. Module-preload links in the page head fetch the Notes dependency graph alongside the entry module instead of waiting for nested imports; keep their URLs in sync with the release identifier. The Supabase API remains external and initial sign-in still fetches the complete cloud vault. No private note content is bundled or cached in browser storage by this change.

1. Create a Supabase project at https://supabase.com/dashboard.
2. Run `notes/supabase.sql` in its SQL editor. The row-level policies restrict each account to its own vault. Never disable row-level security.
3. In Supabase Authentication, enable the Email provider. Set the Site URL to `https://harshitmuhal.github.io/notes/` and add that exact URL to allowed redirect URLs. For local development, also allow `http://localhost:8000/notes/`.
4. Fill `supabaseUrl` and `supabaseKey` in `notes/config.js` with your project URL and **publishable key** (or legacy **anon** key). These are intentionally public. Never use a secret or service-role key; those bypass database policies.
5. Deploy the files to the branch used by GitHub Pages. Visit `/notes/`, enter your email, and open the sign-in link on the same device. Repeat on other devices with the same email to access the same vault.

For a personal-only installation, create/invite your account in the Supabase dashboard first, then disable **Allow new users to sign up** in Authentication settings. Other accounts otherwise get their own separate vaults, not access to yours. Supabase's default email service has delivery restrictions and rate limits; configure custom SMTP for reliable delivery to other addresses.

## Google sign-in

The login page also offers **Continue with Google**. Enable **Google** under Supabase Authentication > Sign In / Providers. Create a **Web application** OAuth client in Google Auth Platform, add your Supabase provider's callback URL as its authorized redirect URI, then paste the Google Client ID and Client Secret into Supabase's Google provider settings. Keep the secret in Supabase only; never add it to `config.js` or the repository.

Each new Google sign-in requests `prompt: select_account`. If the notes page is already signed in, sign out first to switch accounts. Google may already know your account and verified email from your browser session; the site does not receive your Google password. Email sign-in remains available alongside Google.

For Google authorized JavaScript origins, use `https://harshitmuhal.github.io` and `http://localhost:8000` for local testing. Keep `https://harshitmuhal.github.io/notes/` and `http://localhost:8000/notes/` in Supabase's allowed redirect URLs. The same button uses the current site's origin to return to `/notes/`, so it works locally and on GitHub Pages. No notes database changes are required. A different Supabase account still has a separate private vault.

Google's authorized redirect URI is your hosted Supabase project's `/auth/v1/callback` URL, copied from the provider settings, not either of the app's `/notes/` URLs. To show a friendly app name on Google's consent screen, configure Google Auth Platform > Branding; Google may require brand verification. Replacing the Supabase hostname itself requires a custom Supabase domain. Renaming the Supabase project does not change that hostname.

## How saving works

Background refreshes check the cloud revision first and only download/re-render the vault if it changed. This preserves the editor and undo history when nothing changed. Initial sign-in and explicit **Reload cloud copy** still fetch the complete vault; notes are not cached to persistent browser storage. Sidebar rendering calculates folder counts and note ordering once per pass, and normal text/title edits update the edited row without rebuilding the list unless search results or ordering change.

Notes and categories autosave after a short pause. The sidebar contains your notes; the main area is one editor. Use **Text / Heading 1 / Heading 2 / Heading 3**, **Bullet list**, **Numbered list**, or **Checklist** to mix paragraphs and multiple lists in the same note. The compact formatting bar uses icon buttons with accessible labels and hover tooltips; the list icons show bullets, numbers, and checkboxes. Click a checklist box to check it and strike through its text; click again to undo. Press Enter for another list item and Enter twice to return to a paragraph. Bold, italic, and strikethrough are also available. Each note belongs to one category. Deleting a category moves its notes into Inbox. Numbered lists support the same nesting and cloud saves as other lists, with no database migration needed.

Press **Tab** anywhere in a list or checklist item to nest it; **Shift+Tab** moves it back a level. Select multiple items to indent or outdent them together. The **Indent / Outdent** toolbar buttons provide the same controls on mobile. Up to eight indentation levels are supported, and nesting and checkbox completion persist in cloud saves. Checking a parent does not automatically check its nested items.

The **Underline** button (or Ctrl/Cmd+U), **Font colour** palette (A with a colour line), and **Text highlight** palette format selected text or subsequent typing at the cursor. Choose **Default text colour** to follow the current theme and **No highlight** to remove a highlight. **Clear formatting** also removes underline and both colours. Explicit colours are saved as six-digit hex values and remain the same across themes; the default text colour adapts. Highlight choices use pale colours with dark default text for readability in either theme. These attributes sync with the existing rich note content; no database changes are needed.

Select text and use the chain-link toolbar button to attach an **http:// or https://** URL in the styled link dialog. Place the cursor inside a link and use the same button to edit its URL, or choose **Remove link** without deleting the text. Cancel or Escape leaves the note unchanged. Invalid URLs show an error inside the dialog. Ctrl/Cmd-click a link to open it on desktop, or tap it on a touch device. Normal desktop clicks position the cursor for editing. Links are underlined, work inside headings and nested checklists, and sync with the note; unsupported or malformed URLs are rejected. No database migration is needed.

Delete note/folder and unsaved-draft discard actions use themed confirmation dialogs with Cancel as the initial focus. Escape cancels rather than closing the explorer beneath a dialog. Folder terminology is consistent throughout the UI; internal storage still uses `categories`. Search distinguishes an empty folder from **No matching notes in this folder**. The explorer's **Show note previews** toggle adds snippets and modified dates; it is off by default and applies only to this tab. The top header identifies the current note rather than implying multiple open tabs. Mobile and coarse-touch buttons have larger hit areas, including folder deletion, formatting, and sync recovery controls.

The **Folder** dropdown above the title moves the current note, updates folder counts, and selects the destination folder. The breadcrumb shows the current note's actual folder, including when browsing All notes. The note title is separate from the editor's content headings and has a larger, bolder style. Existing tasks from the old standalone to-do panel remain in the migrated **Things to do** note.

Drag a folder or note row with a mouse to arrange it. On touch screens, hold anywhere on the row briefly, then drag; a swipe started immediately still scrolls, and a tap still selects. There are no dotted drag grips or grab-hand cursors. An insertion line shows the destination, the list auto-scrolls near its edges, and order is saved only when you drop. Escape or dropping outside the list cancels the move. Moving an item inserts it into its new position rather than swapping with the destination. Dragging never changes a note's folder.

Each row's **Actions** (three dots) button offers **Move up / Move down** as a keyboard and non-drag alternative. Custom folders also offer **Rename folder**; Cancel/Escape makes no change and names must remain unique. Inbox cannot be renamed or deleted, but it can be reordered. **All notes** always stays first and is a view, not a folder. Clear search before rearranging: dragging and move actions are disabled while a search is active. Folder order is saved in the existing categories array. Notes remain newest-edited-first until you first move a note; then `noteOrder` preserves manual positions even when editing. New notes appear before existing manually ordered notes. Reordering within a folder leaves notes outside that folder in their existing global positions. The order and folder names autosave with the vault and sync across devices; no SQL migration is required. The notes page shares the portfolio's HM favicon.

The icon rail toggles the file explorer and opens search. The explorer shows folders and note files; the active note appears in the current-note header. On small screens the explorer opens as a drawer and closes when you select a note. The + button in the header creates a note even when the explorer is hidden. Sync state, retry, and cloud-reload controls appear in the workspace header. A compact bottom status bar displays the selected note's character count and last-updated date/time in the browser's locale. The count includes spaces and line breaks in the note body, excludes the title and Quill's required final newline, and counts Unicode code points (an emoji may contain multiple code points). Last updated reflects the note's edit timestamp, not confirmation of a cloud save; the separate sync indicator reports save status. Empty selection shows 0 characters and no timestamp. There is no word counter or export/import feature.

The editor uses the full available width with compact spacing. Light is the default theme; the moon/sun button in the icon rail switches between light and dark. Your theme choice is saved in this browser, independently of your cloud notes.

On mobile, the redundant current-note tab and breadcrumb are hidden, leaving a compact single-row header with the new-note action and sync controls. The folder selector remains available for moving notes. Formatting separators are hidden on narrow screens so they do not wrap onto a line alone. Metadata uses higher-contrast colors and a 12px status bar. Row action buttons have 44px touch targets; rows without any available actions do not open empty popovers. Escape returns focus from a popover to its trigger. The mobile file explorer has an explicit close button, contains keyboard focus while open, and makes the editor behind it inert. **Retry sync** appears only after an actual save error, not during the normal unsaved/autosave interval.

On mobile and touch devices, editable fields use at least 16px text to avoid the small-font focus-zoom trigger. This applies to login email, search, folder/style selectors, the new-folder dialog, and the note body. Pinch-to-zoom remains available. Resizing across responsive breakpoints preserves the explorer's selected open/closed state rather than resetting it. After updating the site, reload to pick up the latest styles; validate focus and keyboard behavior on an actual phone as well as an emulator.

Rich formatting is stored as Quill text operations, not executable HTML, alongside a plain-text copy for searching. Older plain-text notes remain readable; Markdown headings and task lists are recognized when opened. Any tasks from the previous separate to-do panel are automatically preserved in a **Things to do** note in Inbox, with their completion state intact. No database changes are needed.

The page checks for cloud changes on return to the tab, every 30 seconds while visible and not editing, and every 10 minutes while hidden. Background checks ignore lingering editor focus but pause for open dialogs/palettes, row actions, or a drag. Unsaved changes and pending saves prevent automatic reloads. Browsers may throttle or suspend hidden tabs, so the 10-minute background interval is best-effort and does not run with the page/browser closed. Unchanged revisions do not download the full vault. Concurrent saves use a revision check: a stale device cannot silently overwrite newer changes. On a conflict, copy unsaved note text somewhere safe, reload the cloud copy, then add any desired draft content back into the editor. A plain-text copy does not preserve rich formatting. This is cross-device sync, not real-time collaborative editing.

If saving fails or you are offline, the page shows an error and retains the unsaved draft **in memory only**. Keep the tab open and retry syncing, or copy unsaved text somewhere safe before leaving. There is no offline persistent cache of note content. Authentication persists in browser storage; sign out on shared devices. Browser sessions can expire, so preserve unsaved text before signing in again.

## Local development

From the repository root, run `python -m http.server 8000 --bind 127.0.0.1`, then open `http://localhost:8000/notes/`. Use an HTTP server rather than opening the file directly. The Supabase browser library and Quill editor load from jsDelivr and require an internet connection. Keep the production Supabase Site URL unchanged when adding the local allowed redirect URL.

Run the focused sync, content, organization, and theme tests with `node --test notes/vault.test.mjs notes/content.test.mjs notes/organization.test.mjs notes/theme.test.mjs`.

## Verify your deployment

Sign in with the same account in two browser profiles. Create a category, note, and task in the first, wait for **Synced to cloud**, then reload the second. Check and uncheck the task and confirm its state persists after reloading. A different account must see an empty, separate vault. To check conflict handling, edit the same previously loaded vault in both profiles before either refreshes: the second save should report a conflict, not overwrite the first.

Also verify Google account selection after signing out, a folder move from All notes, title versus H1/H2/H3 formatting, and the light/dark toggle. On a phone, focus the login email and note/search inputs, type, and confirm that the icon rail remains reachable without manually zooming out.

## Files and Data Safety

- `index.html`, `style.css`, and `app.js`: workspace UI, sign-in actions, and interactions.
- `content.js`: rich-text operations, legacy text conversion, and standalone-task migration.
- `organization.js`: legacy/custom note ordering, stepwise moves, and insertion into visible results.
- `reorder.js`: mouse/touch drag gestures, insertion feedback, cancellation, and list-edge auto-scroll.
- `vault.js`: cloud loading, saves, revision checks, and data validation.
- `theme.js`: browser-local light/dark preference, restored before styles render.
- `config.js`: public Supabase URL and publishable/anon key only.
- `supabase.sql`: initial table and row-level policies; run once, not as a repeat deployment migration.

Static site files and documentation are public. Privacy comes from Supabase authentication and row-level policies, not the `/notes/` URL or `noindex` metadata. Do not commit private note backups, access tokens, or note screenshots to the repository.
