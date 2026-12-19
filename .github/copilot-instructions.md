# Repository Engineering Standards

## 1. Architecture & Dependency Direction
- **Deployment Model:** Static site hosted on GitHub Pages using native browser ES modules. Do not introduce bundlers, transpilers, or manual cache-busting query strings unless explicitly requested.
- **Strict Layering:** Maintain inward dependency flow: `presentation -> application -> domain` and `infrastructure -> domain`.
  - **Domain:** Pure, deterministic business logic (validation, ordering, conflict resolution). Must have zero dependencies on the DOM, network, or storage APIs.
  - **Application:** Use cases, local/cloud state projection, and sync scheduling (debounce, backoff, visibility/reconnect triggers). Must not contain raw SQL, direct storage calls, or DOM manipulation.
  - **Infrastructure:** Isolated adapters for local persistence (IndexedDB), remote RPCs, and telemetry.
  - **Presentation:** Cohesive UI controllers driven by explicit state and callbacks. Keep screen-level orchestration separate from reusable DOM helpers.

## 2. Offline-First & Data Integrity Invariants
- **Local-First Durability:** Write local drafts and outbox mutations to local storage before attempting any cloud sync.
- **Idempotency & Concurrency:** All remote mutations must go through idempotent RPCs using operation UUIDs and compare-and-swap revision checks—never direct client-side table writes.
- **Conflict & Visibility Behavior:** Preserve manual conflict resolution, suppress background polling when tabs are hidden, and trigger immediate catch-up sync when a tab becomes visible or reconnects.

## 3. Security & Privacy Boundaries
- **Zero-Trust Authorization:** Browser route guards and hidden UI elements are UX only—never a security boundary. Enforce Row-Level Security (RLS) and per-user ownership on every database table and RPC.
- **Secrets & Config:** Keep all deployment settings in the single designated config file. Never commit service-role keys, private tokens, or secrets. Missing optional telemetry keys must degrade gracefully without blocking auth, editing, or sync.
- **Untrusted Input & Navigation:** Sanitize all rich-text note content against a strict allowlist; never render raw HTML. Validate post-login redirects to same-origin paths and strip auth parameters from return URLs.
- **Strict Telemetry Privacy:** Telemetry is best-effort and non-blocking. Only emit allowlisted diagnostic events—never log note/folder IDs, titles, content, search queries, raw error stacks, full URLs, or credentials. Attribute analytics identity strictly from server-verified auth sessions, with autocapture, session replay, and pageviews disabled.

## 4. Accessibility & Error UX
- **Inclusive UI:** Maintain full keyboard navigation, visible focus states, focus trapping/restoration in modals, semantic ARIA labels, pinch-to-zoom support, >=16px mobile input font sizes, and >=44px touch targets.
- **Explicit Failures:** Surface errors clearly using standardized user-friendly error states; never fail silently or mask failures with empty/success states.

## 5. Verification & Documentation
- Run the test suite, formatter check, and browser integration tests before completing runtime changes.
- Add targeted unit or integration tests for new logic and security/privacy invariants.
- Keep architecture and setup documentation synchronized when changing data flows, database RPCs, or deployment requirements.
