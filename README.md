# Little Steps — Trusted 24×7 Childcare Platform

Little Steps is a full-stack childcare operations and verification platform built with Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, shadcn/ui, Drizzle ORM, Neon PostgreSQL, Express 5, Nodemailer, and Bun.

This repository currently ships:

- Public landing page, navigation bar, and footer
- Protected Admin Portal (`/admin/*`) and organization-scoped Provider Portal (`/provider/*`) with email OTP authentication, HttpOnly session cookies, CSRF protection, and role-discriminated `OperationActor` enforcement
- Granular RBAC permissions for administration, verification, and private document handling
- Independent provider, centre, and caregiver verification workflows
- Persistent S3-compatible private verification document storage with SHA-256 integrity verification
- ClamAV `zINSTREAM` malware scanning integration with fail-closed quarantine enforcement
- Genuine PostgreSQL transactions (Neon WebSocket `Pool`) for multi-step approvals and audit consistency
- Booking oversight, safety incident management, analytics, tamper-evident audit logs, and platform settings

---

## 1. Project Setup

### Prerequisites

- **Bun** `>= 1.3` (workspace package manager: `bun@1.3.10`) or **Node.js** `>= 20`
- **Neon PostgreSQL** (or local PostgreSQL 16+ for isolated transaction integration tests)
- **SMTP credentials** for Admin OTP email delivery
- **S3-compatible private object storage** (Amazon S3, Cloudflare R2, or MinIO) for production document storage
- **ClamAV (`clamd`)** TCP service for production malware scanning

### Installation & Local Development

1. Install dependencies:

   ```bash
   bun install
   ```

2. Create a local `.env` from [`.env.example`](./.env.example) and supply local development values (never commit `.env`).

3. Start the Next.js development server:

   ```bash
   bun dev
   ```

4. Open `http://localhost:3000` (landing page) and `http://localhost:3000/admin/login` (Admin Portal).

### Architecture Overview

- `app/` — Next.js 16 App Router pages, layouts, and Route Handlers (`app/api/v1/admin/**`).
- `config/db.tsx` & `config/schema.ts` — Neon PostgreSQL connection pool (`@neondatabase/serverless` WebSocket `Pool` for genuine `BEGIN`/`COMMIT`/`ROLLBACK` transactions + Neon HTTP for standalone reads) and Drizzle ORM schema.
- `drizzle/` — Versioned SQL migration files managed by `drizzle-kit`.
- `server/` — Backend services (`operations.service.ts`, `admin-auth.service.ts`, `audit.service.ts`, `document-storage.service.ts`, `s3-storage.adapter.ts`, `document-scanner.service.ts`), RBAC permissions (`security/permissions.ts`), cryptography (`security/crypto.ts`), runtime config validator (`config/runtime-config.ts`), HTTP dispatcher (`dispatcher.ts`), Next.js Route Handler adapter (`next-adapter.ts`), Express 5 app (`app.ts`), and Nodemailer transport (`mail/nodemailer.ts`).
- `lib/` — Typed Axios client (`lib/api/axios-client.ts`), admin API wrappers (`lib/api/admin-api.ts`), shared TypeScript contracts (`lib/admin/types.ts`), and Zod schemas (`lib/admin/validation.ts`).
- `tests/` — Automated verification suites covering admin portal workflows, S3/ClamAV document storage & scanning, and live PostgreSQL transaction integrity.

### Database Migrations

Migrations are stored in `drizzle/` and are **never auto-applied** during application startup or builds.

- Validate migration metadata integrity:

  ```bash
  ./node_modules/.bin/drizzle-kit check
  ```

- Generate a new migration after schema edits:

  ```bash
  ./node_modules/.bin/drizzle-kit generate
  ```

- Apply migrations manually during a controlled maintenance window (against a verified backup):

  ```bash
  ./node_modules/.bin/drizzle-kit migrate
  ```

### Running Tests & Checks

| Command | Purpose |
| --- | --- |
| `bun run check:hygiene` | Repository hygiene guard rejecting tracked `.private-storage/`, `.env*` secrets, private keys, or verification docs in `public/` |
| `./node_modules/.bin/tsc --noEmit` | Strict TypeScript type-check |
| `bun run lint` | ESLint across the repository |
| `bun run test:admin` | Admin Portal auth, RBAC, verification, expiry, evidence review, HTTP 413 bounds, SMTP & runtime config tests |
| `bun run test:documents` | S3 SigV4 storage adapter, fail-closed production guards, DB-failure orphan compensation, local-to-S3 migration, and ClamAV `zINSTREAM` TCP scanning tests |
| `bun run test:availability` | Phase 3 availability, hourly/full-day/overnight schedules, IANA timezones, DST gaps/fall-back, blackouts, age-group limits & privacy tests |
| `bun run test:booking` | Phase 3 booking engine, decimal-safe pricing snapshots, idempotency, cancellation, atomic rescheduling & API RBAC security tests |
| `bun run test:scheduling` | Phase 3 caregiver verification eligibility, shift conflicts, break gaps, ratio enforcement & non-destructive reassignment flagging tests |
| `bun run test:attendance` | Phase 3 check-in, authorized check-out, overdue physical occupancy safety, late pickup, overnight checkout & append-only corrections tests |
| `bun run test:eligibility` | Phase 3.1 child DOB/verified age calculation, min/max age enforcement, spoofed `ageGroup` protection & age-threshold rescheduling tests |
| `bun run test:pickup` | Phase 3.1 authorized child pickup registry, guardian challenge OTP, HMAC PIN, revocation/expiry & dual-admin emergency override tests |
| `bun run test:idempotency` | Phase 3.1 actor/operation/resource-scoped idempotency, SHA-256 payload fingerprinting, cross-actor isolation & HTTP `409` conflict tests |
| `bun run test:notifications` | Phase 3.1 concurrency-safe outbox claiming, crashed-worker lease recovery, once-only in-app delivery & exponential email backoff tests |
| `bun run test:exceptions` | Phase 3.1 event-boundary subinterval capacity exceptions, `NAMED_SHIFT_REQUIRED` staffing & read-only `GET` availability tests |
| `bun run test:reconciliation` | Phase 3.1 read-only historical booking diagnostics, dry-run/operator-authorized backfill & `ON DELETE RESTRICT` attendance retention tests |
| `bun run test:guardian-otp` | Phase 3.2 real Nodemailer guardian OTP delivery, signed verification links, admin non-bypass, 5-attempt lockout, resend cooldown & concurrency tests |
| `bun run test:emergency-pickup` | Phase 3.2 least-privilege `attendance:approve_emergency_pickup`, independent two-person Stage A/B/C workflow, step-up OTP & single-use checkout tests |
| `bun run test:age-bands` | Phase 3.2 conservative cross-band birthday rejection across eligibility/availability/create/confirm/reschedule & multi-timezone tests |
| `bun run test:staffing` | Phase 3.2 unified caregiver assignment validator (stricter ratio vs shift cap), break-overlap protection & full-coverage `staffingFlagged` recovery tests |
| `bun run test:reliability` | Phase 3.2 post-commit outbox fault tolerance, `actor_id -> users.id` idempotency identity, transactional reconciliation revalidation & scheduled maintenance tests |
| `bun run test:provider` | Phase 4 / 4.1 / 4.2 / 4.3 Provider Portal auth, `OperationActor` isolation, DB-serialized OTP reliability, SQL dashboard aggregates, availability preview API contract, SQL booking search/pagination, pickup UX safety, durable security audit retry, settings validation & Zod API validation tests (`PA1`–`PA18`) |
| `bun run test:pg` | Live PostgreSQL transaction isolation, rollback, row-lock contention, and audit atomicity suite (`PG1`–`PG8`, requires `TEST_DATABASE_URL`) |
| `bun run test:concurrency` | Live PostgreSQL Phase 3, 3.1, 3.2, 4, 4.1, 4.2 & 4.3 booking race, idempotency race, caregiver cap race, `FOR UPDATE SKIP LOCKED` outbox, guardian OTP race, emergency pickup DB CHECK constraint, reconciliation, Provider OTP/audit fault isolation, degraded dashboard & SQL deep search/pagination suite (`PG-A`–`PG-R`, requires `TEST_DATABASE_URL`) |
| `bun run maintenance:run` | Run one bounded, lease-protected scheduled maintenance cycle from CLI (cron / worker entrypoint) |
| `bun run build` (or `./node_modules/.bin/next build --webpack`) | Next.js production build |

> **CI Enforcement:** In GitHub Actions (`.github/workflows/ci.yml`), `CI=true` and `REQUIRE_PG_TESTS=true` are set so `tests/postgres-transaction.test.ts` and `tests/capacity-concurrency.test.ts` fail hard instead of skipping if PostgreSQL is unreachable. Never point `TEST_DATABASE_URL` at production `DATABASE_URL` — `config/db.tsx` explicitly rejects identical URLs when `NODE_ENV=test`.

---

## 1b. Phase 3 Real-Time Availability, Booking Engine & Attendance

### Modular Architecture

- `server/services/timezone.utils.ts` — Explicit IANA timezone validation, UTC ↔ local wall-time resolution, DST spring-forward gap rejection, DST fall-back ambiguity detection, cross-midnight local-day interval decomposition, and half-open `[start, end)` overlap semantics.
- `server/services/booking-pricing.service.ts` — Integer minor-unit (`bigint`) decimal-safe pricing for `HOURLY`, `FULL_DAY`, and `OVERNIGHT` bookings with rounding increments, minimum charges, explicit ISO-4217 currency, and immutable `pricingSnapshot` locked on confirmation. Scheduling never marks bookings `PAID`.
- `server/services/capacity.service.ts` — Deterministic PostgreSQL transaction-scoped advisory locking (`pg_advisory_xact_lock(int4, int4)` + `SELECT ... FOR UPDATE`), sweep-line peak-concurrency allocation counting across half-open intervals, age-group vs centre capacity rules, operational exceptions, DB-backed hold expiration, and read-only historical migration impact inspection (`GET /api/v1/admin/bookings/diagnostics/migration-impact`).
- `server/services/caregiver-scheduling.service.ts` — Strict verified/active/non-expired caregiver shift scheduling, overlap conflict protection, break-gap detection, ratio supervision coverage, and non-destructive booking reassignment flagging when caregiver shifts change.
- `server/services/availability.service.ts` — 13-point interval availability calculation covering provider/centre approval, explicit IANA timezone, explicit policy, overnight safety verification, closures/blackouts, age-group capacity, sweep-line overlaps, and verified caregiver shift ratios without leaking child or caregiver PII.
- `server/services/booking.service.ts` — Single authoritative transactional booking creation, confirmation, rejection, cancellation, expiry, no-show, and atomic rescheduling engine with `Idempotency-Key` support and transactional notification outbox (`booking_notification_outbox`).
- `server/services/attendance.service.ts` — Authorized check-in, verified-pickup check-out, overdue physical occupancy tracking (occupancy is never auto-released when scheduled `endTime` passes), late pickup tracking, overnight checkout, and append-only audited attendance corrections.

### Concurrency Strategy & Limitations

- All booking writes (`create`, `confirm`, `reschedule`, `cancel`, `reject`, `check-in`, `check-out`, `capacity-rules`, `availability-exceptions`, `caregiver-shifts`) acquire deterministic centre-scoped PostgreSQL advisory locks (`pg_advisory_xact_lock`) sorted by `centerId` plus `FOR UPDATE` row locks inside a genuine Neon WebSocket `Pool` PostgreSQL transaction.
- Cached or polled availability is strictly advisory (`transactionalRevalidationRequired: true`); final capacity and staffing are always re-checked inside the confirmation transaction.
- **Scale note:** Per-centre advisory locking serializes concurrent writes within the *same* centre cleanly with zero deadlocks while allowing full parallelism across different centres. Very high single-centre write contention (hundreds of concurrent checkouts per second at one centre) can be further partitioned by `(centerId, localDate)` if future scale warrants it.

### Phase 3.1 Stabilization, Child Safety & Operational Reliability

- **Child Age Eligibility (`server/services/child-eligibility.service.ts`):** Evaluates exact completed calendar months at both `startTime` and `endTime` in the centre's IANA timezone from verified `dateOfBirth` (or verified `ageMonths` + `ageVerifiedAt`), enforces `capacity_rules` (`minAgeMonths`, `maxAgeMonths`) and `centers.ageGroupsSupported`, blocks spoofed/stale `ageGroup` strings, dynamically updates age bands on rescheduling across birthdays, and never fabricates birth dates.
- **Shift-Bound Caregiver Safety:** `caregiver_assignments` always link to an active covering `caregiver_shifts` row (`shiftId` non-null) verified for active/background-checked status, age-group qualification, uninterrupted shift coverage without break gaps, and concurrent child supervision limits. Centres can enforce `staffingAssignmentMode = 'NAMED_SHIFT_REQUIRED'` or `'ROSTER_RATIO_WITH_OPTIONAL_NAMED'`. Suspending/rejecting a caregiver or cancelling a shift flags affected active bookings (`REASSIGNMENT_REQUIRED`) and computes verified replacement suggestions without silently cancelling confirmed bookings or removing checked-in children.
- **Authorized Child Pickup Registry (`server/services/pickup-authorization.service.ts`):** Client-supplied `pickupVerified: true` is never sufficient alone. Checkout requires either (a) the child's active registered parent, (b) an `ACTIVE`, non-revoked, non-expired `authorized_pickups` delegate confirmed by the parent's 6-digit cryptographic challenge (admins cannot unilaterally self-activate delegates; optional HMAC `pinHash` verified for `GUARDIAN_PIN`), or (c) a controlled dual-admin emergency override (`attendance:override_pickup` permission, distinct active approved `secondApproverAdminId`, physical ID verification notes, `>= 15`-char reason, immutable audit log, and immediate parent alert).
- **Scoped Operation Idempotency (`server/services/booking-idempotency.service.ts`):** Binds `Idempotency-Key` to `(actorId, actorScope, operation, targetResourceId, requestFingerprint)` via SHA-256 canonical payload hashing, `UNIQUE (actor_id, idempotency_key)`, and outermost `pg_advisory_xact_lock`. Reusing the same key with different parameters or operations returns HTTP `409 IDEMPOTENCY_KEY_CONFLICT`; different actors are strictly isolated.
- **Concurrency-Safe Notification Outbox (`server/services/notification-outbox.worker.ts`):** Claims batches atomically via `SELECT ... FOR UPDATE SKIP LOCKED` with worker leases (`claimedByWorkerId`, `leaseExpiresAt`) and crashed-worker recovery. Tracks In-App (`notifications_source_outbox_unique_idx` enforces once-only in-app creation across retries) independently from Email (exponential backoff up to `maxAttempts`, then `PERMANENTLY_FAILED`). *External SMTP delivery note:* Because SMTP does not support 2-phase commit with PostgreSQL, email delivery is durable **at-least-once** (a worker crash strictly between SMTP `250 OK` and the local status update could resend the email upon lease recovery, while in-app notifications remain strictly once-only).
- **Subinterval Capacity Exceptions, Read-Only GETs & Hold Maintenance:** `evaluateSubintervalCapacityTimeline` partitions `[startTime, endTime)` at every allocation, exception, shift, and break boundary so partial-window capacity reductions apply accurately without blocking non-overlapping hours or exceeding `approvedCapacity`. `GET` availability/utilization endpoints perform zero database writes; expired `HELD` allocations are excluded at query time and cleaned up idempotently via `POST /api/v1/admin/bookings/maintenance/cleanup-holds` (recommended every 5–10 minutes via cron/scheduler).
- **Historical Reconciliation & Safeguarding Retention (`server/services/booking-reconciliation.service.ts`):** `GET /api/v1/admin/bookings/diagnostics/reconciliation-report` runs a read-only 12-point diagnostic; `POST /api/v1/admin/bookings/diagnostics/reconcile` defaults to `dryRun: true` and requires `confirmOperatorAuthorization: true` to backfill missing future/checked-in allocations safely without fabricating historical records. `attendance_events.booking_id` uses `ON DELETE RESTRICT` so routine booking deletion cannot destroy child-safeguarding attendance evidence; long-term archival/pseudonymization durations remain an organizational legal policy decision.

### Phase 3.2 Final Safeguarding, Guardian OTP, Two-Person Emergency Pickup & Maintenance

- **Real Guardian Email OTP Delivery & Confirmation (`server/mail/guardian-verification.mail.ts`, `app/guardian/confirm-pickup/page.tsx`, `app/api/v1/guardian/pickup-confirm/route.ts`):** Reuses the existing Nodemailer SMTP stack (`resolveSmtpTransportConfig`), delivers 6-digit OTPs and purpose-bound HMAC-SHA256 signed verification links exclusively to the child's verified active parent email (`users.id === child.parentId && emailVerified === true`), never exposes plaintext OTPs or tokens in API responses/logs/outbox rows, enforces 15-minute expiry, 5-attempt durable atomic lockout, 60-second resend cooldown (invalidating prior codes/links via `challengeVersion`), and prevents administrators from activating delegates on a guardian's behalf.
- **Independent Two-Person Emergency Pickup Approval (`server/services/emergency-pickup.service.ts`):** Emergency child release uses a three-stage database-backed workflow (`emergency_pickup_approval_requests` with DB constraint `second_admin_id <> requesting_admin_id`): Stage A request (`attendance:override_pickup`), Stage B independent second-administrator session review (`attendance:approve_emergency_pickup`, optional fresh step-up OTP, live DB eligibility & anti-self-approval checks), and Stage C atomic single-use checkout consumption (`emergencyRequestId`, SHA-256 details fingerprint match, server wall-clock expiry check, unique partial index `attendance_events_emerg_req_unique_idx`). Supplying bare `secondApproverAdminId` on checkout always fails closed with HTTP `403`.
- **Least-Privilege Sensitive Permissions & Diagnostics (`server/security/permissions.ts`, `server/services/permissions-diagnostics.service.ts`):** Dedicated `"attendance:approve_emergency_pickup"` permission is never implicitly granted by default standard admin permissions or legacy operational expansion. Inspect `GET /api/v1/admin/bookings/diagnostics/permissions-impact` before rolling out permission audits.
- **Conservative Cross-Band Child Age Consistency & Unified Staffing Recovery:** Intervals that cross a centre age-band boundary (such as a child's birthday during an overnight/multi-day booking) are consistently rejected across eligibility, availability, creation, confirmation, rescheduling, and reconciliation. All caregiver assignments route through `validateAndCreateCaregiverAssignmentInsideTx` enforcing `Math.min(shift.maxConcurrentChildren, ratio.childrenPerStaff)`, and `recalculateBookingStaffingRecoveryInsideTx` clears `staffingFlagged` only after full interval ratio, break, and policy coverage is restored.
- **Post-Commit Outbox Fault Isolation, Actor Idempotency & Transactional Reconciliation:** Post-commit outbox crashes are caught and logged without turning committed bookings into HTTP `500`s while preserving retryable outbox records; `booking_operation_idempotency.actor_id` always references an authenticated `users.id` with separate `provider_id` / `center_id` columns; `executeHistoricalBookingReconciliation` revalidates all booking, capacity, exception, age, and staffing invariants inside locked transactions before inserting allocations.
- **Scheduled Maintenance Automation (`server/services/scheduled-maintenance.service.ts`, `app/api/v1/internal/maintenance/run/route.ts`, `scripts/run-maintenance.ts`):** Runs bounded, lease-protected (90-second `ops:scheduled_maintenance_lease`), idempotent cycles with per-subtask partial-failure isolation covering expired hold cleanup, notification outbox processing/retry/lease recovery, expired emergency approval expiration, expired idempotency cleanup, and bounded durable security audit retry flushing (`server/services/security-audit-reliability.service.ts`), recording non-PII telemetry in `platform_settings`.
  - **Authoritative Primary Scheduler — GitHub Actions (`POST`, every 15 minutes):** [`.github/workflows/maintenance.yml`](./.github/workflows/maintenance.yml) runs on `*/15 * * * *` and invokes `POST /api/v1/internal/maintenance/run` with `Authorization: Bearer <CRON_MAINTENANCE_SECRET>` (minimum 32 chars). Configure `APP_MAINTENANCE_URL` and `CRON_MAINTENANCE_SECRET` in GitHub Repository Secrets to activate; while unconfigured, the workflow emits a `::warning::` annotation, writes a `SKIPPED (Not Configured)` job summary, and visibly skips the execution step instead of reporting a successful run.
  - **Vercel Cron Fallback (`GET`, daily at 03:00 UTC):** [`vercel.json`](./vercel.json) schedules `0 3 * * *` (`GET /api/v1/internal/maintenance/run`), authenticated via Vercel's native `CRON_SECRET` (>= 32 chars) in Vercel Project Settings. Safe alongside the 15-minute GitHub Actions scheduler because the 90-second DB execution lease prevents concurrent overlap.
  - **CLI Worker Trigger:** Execute `bun run maintenance:run` from an external cron runner or scheduled container job with database env vars configured (exits non-zero on partial failures).

### Phase 4.1–4.3.1 Provider Portal, Durable Security-Audit Outbox & Production Hardening Summary

- **Schema & Migrations:** 38 Drizzle PostgreSQL tables across 8 strictly additive migrations in `drizzle/` (latest: `drizzle/20261212140455_phase4_3_1_security_audit_outbox/migration.sql` adding `security_audit_outbox` and `admin_audit_logs.event_dedupe_key`), enforced by 20 automated test suites (18 unit/integration suites + 2 live isolated PostgreSQL suites `PG1`–`PG8` and `PG-A`–`PG-S`).
- **Role-Discriminated `OperationActor` (`server/security/operation-actor.ts`):** Separates `ADMIN` and `PROVIDER` actors across all shared services (`booking`, `capacity`, `caregiver-scheduling`, `attendance`, `pickup-authorization`) with strict provider ownership scoping and audit attribution.
- **Provider Availability API Contract & Degraded States (`lib/provider/types.ts`, `lib/api/provider-api.ts`, `server/services/provider-portal.service.ts`):** Aligns client and server `ProviderAvailabilityPreviewResult` types field-for-field (`peakAllocated`, `maxCapacity`, `requiredCaregivers`, `eligibleCaregiversOnDuty`) and distinguishes `AVAILABLE`, `UNAVAILABLE`, `SETUP_INCOMPLETE`, and sanitized `ERROR` states on the Provider Dashboard.
- **SQL-First Provider Booking Search & Pagination:** Filters provider ownership, centre, status, date range (`from`/`to`), and `ILIKE` text search in PostgreSQL before deterministic `ORDER BY start_time DESC, id DESC LIMIT/OFFSET` pagination with accurate total metadata.
- **Authorized Pickup UX & Provider Settings Validation (`lib/provider/pickup-ux.ts`, `lib/provider/validation.ts`):** Distinguishes loading/error/empty/verified/pending/revoked/expired pickup states with explicit retry controls while preserving direct registered-parent verification and server-side enforcement; validates Provider Settings cutoffs and rates explicitly against backend Zod bounds with zero silent default overwrites.
- **Durable PostgreSQL Security-Audit Outbox (`server/services/security-audit-reliability.service.ts`, `security_audit_outbox`):**
  - Replaces the legacy `platform_settings` JSON array (`ops:pending_security_audit_queue`) with a dedicated `security_audit_outbox` table using unique `event_id` and `dedupe_key` indexes plus `admin_audit_logs.event_dedupe_key` uniqueness.
  - Enqueues atomically via `ON CONFLICT DO NOTHING` (eliminating read-modify-write lost-event races during concurrent flushes), claims work via `FOR UPDATE SKIP LOCKED` with 60-second worker leases, recovers expired leases after worker crashes, and delivers `admin_audit_logs` insertion + outbox `DELIVERED` completion inside a single atomic PostgreSQL transaction.
  - Failed deliveries schedule exponential backoff (`RETRY_SCHEDULED`); events exhausting `max_attempts` transition to retained `DEAD_LETTER` status with `alerted_at` operational metadata (never silently discarded).
  - **PostgreSQL Unavailability Policy:** Supports explicit `fail_closed` (`SecurityAuditDurabilityError`, HTTP `503`) for flows requiring guaranteed durable audit persistence and `degrade_memory` (explicitly non-durable bounded process-local buffer, drained when PostgreSQL recovers) for post-SMTP auth audits so already-delivered OTP emails are never misreported as SMTP failures or resent.
  - **Idempotent Legacy Queue Reconciliation:** `reconcileLegacySecurityAuditQueue()` automatically drains any pre-4.3.1 `ops:pending_security_audit_queue` entries into `security_audit_outbox` with re-sanitization and `ON CONFLICT DO NOTHING` deduplication before marking the legacy JSON payload reconciled.
  - **Retention & Investigation Policy:** Retain `DELIVERED` outbox rows for operational auditing (archivable/purgeable after 30–90 days in a controlled retention job once verified in `admin_audit_logs`); retain `DEAD_LETTER` rows indefinitely until an operator investigates and resolves the underlying failure.
- **Recursive Sensitive Audit Sanitization (`server/services/audit.service.ts`):** Canonically normalizes both incoming keys and the sensitive-key denylist (catching underscore, hyphen, camelCase, and uppercase variants such as `ADMIN_OTP_HMAC_SECRET`, `adminOtpHmacSecret`, `SMTP_PASS`, `DATABASE_URL`, `CRON_MAINTENANCE_SECRET`, `session_token`, `csrfToken`), recursively traverses nested objects AND arrays, blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`), handles circular references (`[CIRCULAR]`), caps depth/array/object/byte payload sizes, and redacts inline DB/Redis URIs, URL credentials, and Bearer/Basic tokens.
- **Reserved Internal Platform Settings Isolation (`server/security/reserved-settings.ts`, `server/services/operations.service.ts`):** Centralizes namespace and category protection (`ops:*`, `ratelimit:*`, `internal:*`, `system:*`, `maintenance:*`, `security_audit:*`, `RATE_LIMIT_INTERNAL`), filtering internal keys from `GET /api/v1/admin/settings`, rejecting writes and casing/whitespace/category-spoofing attempts with HTTP `403`, and omitting raw `settingValue` dumps from `PLATFORM_SETTINGS_UPDATED` audit records. Approved non-PII outbox metrics are exposed strictly via permission-gated `GET /api/v1/admin/audit-logs/outbox-metrics` (`audit:read`) and `GET /api/v1/admin/bookings/maintenance/status` (`bookings:read`).
- **Phase 5 (Parent Portal) & Production Rollout Prerequisites:** Before production launch or Phase 5 rollout: (1) take a Neon snapshot/branch backup, baseline `drizzle.__drizzle_migrations` for migrations 1–7 on Neon, and apply migration #8 (`20261212140455_phase4_3_1_security_audit_outbox`) in a controlled maintenance window; (2) clear `S3_SESSION_TOKEN` for Cloudflare R2; (3) set `DOCUMENT_STORAGE_DRIVER="s3"` and `NEXT_PUBLIC_APP_URL="https://<prod-domain>"` in Vercel production; (4) deploy a reachable private ClamAV `clamd` service; and (5) configure GitHub Actions maintenance secrets (`APP_MAINTENANCE_URL`, `CRON_MAINTENANCE_SECRET`).
  - **Phase 3.2 Migration & Rollback Note:** Migration `drizzle/20261201170505_phase3_2_safeguarding_guardian_otp_emergency_pickup/migration.sql` is strictly additive (new tables `guardian_verification_outbox` and `emergency_pickup_approval_requests`, nullable/defaulted columns and indexes on `authorized_pickups`, `attendance_events`, and `booking_operation_idempotency`). Always snapshot/branch Neon PostgreSQL before running `./node_modules/.bin/drizzle-kit migrate` in a controlled maintenance window.

---

## 2. Verification Document Storage Architecture

### Storage Drivers

Little Steps uses a `DocumentStorageAdapter` abstraction (`server/services/document-storage.service.ts`) supporting two storage schemes stored in `verification_documents.storage_reference`:

- **`s3-private://<unpredictable-key>` (Required in Production):** Implemented via a zero-dependency AWS Signature Version 4 S3-compatible client (`server/services/s3-storage.adapter.ts`) compatible with **Amazon S3**, **Cloudflare R2**, and **MinIO**.
- **`private://<unpredictable-key>` (Development/Test Only):** Stores files under a non-public server directory (`PRIVATE_DOCUMENT_STORAGE_DIR` or `.private-storage/verification-documents`).

**Fail-Closed Production Safeguard:** When `NODE_ENV=production`, local filesystem storage is prohibited. If S3 credentials are missing or `DOCUMENT_STORAGE_DRIVER=local` is set, document uploads fail closed with HTTP `503 DOCUMENT_STORAGE_UNAVAILABLE` rather than silently falling back to ephemeral disk.

### Security Controls

- **Private Bucket Only:** Block all public access (`BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets`). No presigned or public bucket URLs are exposed; all reads stream through authenticated `GET /api/v1/admin/verification-documents/:id/content` with `documents:read` authorization, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Unpredictable Keys & No Credential Leakage:** Object keys use `verification-documents/<YYYY>/<MM>/<random-hex>-<uuid>.<ext>`. Bucket names, endpoints, and IAM credentials are never persisted in `storage_reference` or returned in API responses.
- **Encryption in Transit & At Rest:** Production `S3_ENDPOINT` requires `https://` TLS. Server-side encryption defaults to `AES256` on AWS S3 (`S3_SSE_MODE=AES256` or `aws:kms` with `S3_KMS_KEY_ID`; set `S3_SSE_MODE=none` for Cloudflare R2 managed encryption).
- **Least-Privilege IAM Policy:** Grant the runtime IAM user/role only `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, and `s3:DeleteObject` (needed for compensating cleanup on upload DB failure and authorized retention deletion) scoped to `arn:aws:s3:::<bucket>/verification-documents/*`.
- **Bounded Ingestion & Compensating Cleanup:** Request payloads are enforced before and during body parsing (`Content-Length` pre-check + bounded stream reader) with HTTP `413 PAYLOAD_TOO_LARGE` above limits (10 MB document binary cap; `experimental.proxyClientMaxBodySize: "12mb"` in `next.config.ts`). Magic bytes validate `application/pdf`, `image/png`, and `image/jpeg`. If the database insert fails after writing to object storage, the service attempts compensating object deletion and logs `VERIFICATION_DOCUMENT_ORPHAN_RECONCILIATION_REQUIRED` if cleanup also fails.

### Controlled Local-to-S3 Migration Workflow

If legacy development/staging documents exist on local disk (`private://...`), migrate them idempotently using `migrateLocalDocumentsToPersistentStorage()` in `server/services/document-storage.service.ts`:

1. Configure target S3 environment variables (`S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, optional `S3_ENDPOINT`).
2. Run a dry-run (`dryRun: true`) first to verify file availability and SHA-256 integrity.
3. Execute with `dryRun: false`: each local file is checksum-verified against DB metadata, uploaded to S3, re-verified via `headObject`/`getObject`, and updated atomically to `s3-private://<key>` with a `VERIFICATION_DOCUMENT_STORAGE_MIGRATED` audit record.
4. Local originals are retained until an operator explicitly verifies S3 durability and runs a separate retention cleanup. Set `ALLOW_LEGACY_LOCAL_DOCUMENT_READ="true"` temporarily only if legacy local objects must remain readable during staged cutover.

---

## 3. Malware Scanning Architecture (ClamAV)

### Protocol & Lifecycle

Every uploaded document starts with `malwareScanStatus = "PENDING"` and is streamed over TCP to `clamd` using the ClamAV `zINSTREAM\0` protocol (`server/services/document-scanner.service.ts`).

| Status | Meaning | Preview / Approval Allowed? |
| --- | --- | --- |
| `PENDING` | Awaiting scan or scanner unconfigured | Preview blocked (`409`); Approval blocked |
| `SCANNING` | Active scan lease held (stale lease auto-recovers after 2 min) | Concurrent scan blocked (`409 DOCUMENT_SCAN_IN_PROGRESS`); Approval blocked |
| `CLEAN` | `clamd` returned `stream: OK` matching current SHA-256 checksum | Preview allowed (with `documents:read`); Approval allowed after verified preview inspection |
| `INFECTED` | Malware signature detected; document quarantined (`REJECTED`) | Permanently blocked (`423 DOCUMENT_QUARANTINED`) |
| `ERROR` | Scanner timeout, malformed response, or network failure | Preview & Approval blocked; retryable via `POST /api/v1/admin/verification-documents/:id/scan` (`documents:scan`) |

### Serverless & Managed Hosting Guidance

Next.js serverless platforms (e.g., Vercel Functions) cannot run a local `clamd` daemon inside ephemeral function containers. For production deployment, host `clamd` on a dedicated private VPC container/VM (e.g., ECS Fargate, Cloud Run with VPC connector, Fly.io private app, or Railway internal service) running official `clamav/clamav` with freshclam updates, reachable over private TLS/VPC networking at `CLAMAV_HOST:CLAMAV_PORT`.

- Always bind `clamd` to a private network interface (never expose port `3310` to the public internet).
- If the scanner is unreachable or misconfigured, Little Steps **fails closed** — documents stay `PENDING`/`ERROR` and cannot be previewed or approved until a verified `CLEAN` scan completes.

---

## 4. Production Deployment & Readiness

### Required Environment Variable Names

Do **not** store secrets in source control. Configure these environment variables in your production secret manager (see [`.env.example`](./.env.example) for format guidance):

- **Database:** `DATABASE_URL`
- **Admin Cryptographic Secrets (64-hex / 32-byte minimum):** `ADMIN_OTP_HMAC_SECRET`, `ADMIN_SESSION_SECRET`
- **SMTP OTP Delivery:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- **Persistent Private Object Storage:** `DOCUMENT_STORAGE_DRIVER="s3"`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (plus `S3_ENDPOINT`, `S3_SSE_MODE`, `S3_KMS_KEY_ID`, `S3_FORCE_PATH_STYLE`, `S3_TIMEOUT_MS` as needed)
- **Malware Scanning:** `CLAMAV_HOST`, `CLAMAV_PORT`, `CLAMAV_TIMEOUT_MS`
- **App Origin, Maintenance & Rate Limiting:** `NEXT_PUBLIC_APP_URL` (must be `https://` in production), `NEXT_PUBLIC_API_BASE_URL` (defaults to `"/api/v1"`), `CRON_MAINTENANCE_SECRET` (service secret for `POST /api/v1/internal/maintenance/run`), `CRON_SECRET` (optional Vercel Cron `GET` secret), `TRUST_PROXY`, and optionally `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (PostgreSQL atomic rate limiter is active when Upstash is unset)

### Pre-Deployment Checklist

1. **Database Migrations:** Take a Neon snapshot/branch backup and apply pending migrations in `drizzle/` via `drizzle-kit migrate`.
2. **Storage Provisioning:** Create a private S3/R2 bucket with public access blocked, default encryption enabled, versioning/lifecycle rules configured, and a least-privilege IAM credential set.
3. **ClamAV Provisioning:** Deploy private `clamd` with automated signature updates (`freshclam`) and verify TCP connectivity from the application runtime.
4. **Runtime Configuration Check:** Inspect `GET /api/v1/admin/verification-documents/diagnostics/status` (requires `documents:read`) and verify `productionReady: true`, `documentStorageDriver: "s3"`, and `scannerConfigured: true`.
5. **Historical Audit Review:** Run read-only `GET /api/v1/admin/verification-documents/diagnostics/historical-report` to identify any pre-hardening documents needing re-scan or re-verification.
6. **Isolated PostgreSQL Transaction Verification:** Confirm CI (`.github/workflows/ci.yml`) passed all 10 live PostgreSQL transaction integration cases in `tests/postgres-transaction.test.ts`.
7. **Admin Role Audit:** Verify admin accounts hold explicit granular document permissions (`documents:read`, `documents:review`, `documents:upload`, `documents:scan`) according to least privilege.

### Rollback & Recovery Procedures

- **Application Rollback:** Redeploy the previous container/Next.js release. Schema changes in Phase 2.1 are strictly additive (`storage_reference` carries `s3-private://` vs `private://` without dropping legacy columns), keeping rollback non-destructive.
- **Database Recovery:** Use Neon Point-in-Time Restore (PITR) or branch restore if a migration encounters unexpected issues.
- **Orphaned Storage Reconciliation:** Query `audit_logs` for `action = 'VERIFICATION_DOCUMENT_ORPHAN_RECONCILIATION_REQUIRED'` to identify and purge any S3 object whose DB transaction rolled back and compensating delete failed.
- **Scanner Outage Recovery:** During a `clamd` outage, uploads safely queue in `PENDING`/`ERROR`. Once `clamd` recovers, trigger rescans from the Verification Queue UI ("Retry Scan") or `POST /api/v1/admin/verification-documents/:id/scan`.
