# Insurance claims (back) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A firm with a policy reports a claim, follows it, supplies what is asked and reads the decision, while ARCA works the case inside, with every move recorded.

**Architecture:** One domain in TypeScript decides (`apps/api/src/claims/`), one store applies. A decision is a `ClaimChange` (patch, moves, events, notices, emails) that the store writes in a single transaction. The Supabase store is one `security definer` RPC, which locks the row, checks the revision, checks every move against a table of allowed moves and the actor's role, and only then writes. The in-memory store does the same for mock, pilot and tests, and one conformance suite runs over both.

**Tech Stack:** TypeScript, Hono, Zod, Supabase (Postgres 17 in production, 16 in pilot, PGlite in tests), Supabase Storage, Resend, Vitest, Caddy.

**Spec:** `docs/design-notes/DN-15-siniestros.md` (approved 2026-12-31) and `packages/contracts/src/insurance-claims.ts`. Read both. The process itself is `C:/Users/jesus/Downloads/ARCA_Claims_Spec_CIO.md`; where they differ, DN-15 wins. The front has its own plan, in the Arca-front claims worktree.

## Global Constraints

- Everything in English: code, comments, API messages, emails, commits. No attribution lines in commits.
- Work only in `C:/Users/jesus/projects/Arca-back-claims`, branch `feat/claims`. Never a bare `git stash`. Never open `.env*`. Call no remote service.
- Nothing internal reaches the firm: views for the firm are built field by field from the record, never by spreading or deleting. Claim events are never written to `audit_log`.
- No number that can change is written in the logic: it comes from `CLAIMS_CONFIG` (`claims/config.ts`), and a claim keeps the `config_version` it was opened with.
- Time comes from the injected clock, never from the client. Days are America/New_York (`newYorkDay`, `addDays`).
- Money is integer cents. `disbursement_enabled` and `payment_executed` are always false; no code path sets them.
- Amounts, reasons, names and descriptions never appear in logs or emails. Logs carry ids and error names.
- **SQL:** valid on Postgres 16 and 17 and on PGlite. No object of the `auth` or `storage` schemas. No RPC overloads. RPC arguments that are not scalars are `jsonb`. The PostgREST stand-in (`tests/fixtures/pglite-postgrest.ts`) knows only the filters `eq neq is in lt lte gt gte`, `order` and `limit`: no `or`, no embeds, no `offset`.
- **Tables:** RLS on, no policies, everything revoked from `public, anon, authenticated, service_role`; `service_role` gets `select` only. Sequences revoked. Errors are P0001 with `webapp_<kind>:<name>`.
- Refusals keep the house order: not signed in 401, outsider 404, deleted 410, role 403, then 409 or 422. Claims routes never ask for paid access.
- Only the task that owns a file edits it. Shared files (`services.ts`, `compose.ts`, `env.ts`, `server.ts`, `webapp/routes.ts`, `tests/integration/webapp.test.ts`) belong to Task 1 and Task 8.
- Commands stay short: run the tests of your own files (`npx vitest run <files>`), `npx tsc -b` and `npx eslint <files>`. The full suite runs once per phase, in three shards at the same time.

## Review Focus

1. Two people act on the same claim at once: the second gets `claim_changed` and nothing of theirs is written. (Task 2)
2. A handler loses the case, or the role, while the console is open: the next command and the next document link are refused. (Tasks 4 and 5)
3. The process stops between two runs of the timer, or for three days: no reminder is sent twice and only the latest due one goes out. (Task 6)
4. A renamed file (`.exe` as `.pdf`), an empty file, a name with a path or control characters, and a declared size that lies. (Task 5)
5. A firm whose policy ended 59, 60 and 61 days ago reports: it is accepted in all three, and only from the 60th day is it flagged. (Task 3)

---

## Files

```
apps/api/src/claims/
  types.ts             records, ClaimChange, ClaimsRepository, DocumentStore, errors
  config.ts            CLAIMS_CONFIG by version
  calendar.ts          business days and deadlines in New York
  machine.ts           CLAIM_MOVES: the allowed moves, who makes them
  change.ts            helpers that build a ClaimChange (seal, notices, clocks)
  in-memory.ts         InMemoryClaimsRepository
  supabase.ts          SupabaseClaimsRepository
  access.ts            ClaimsAccess: ops roles and who may read a case
  firm-service.ts      FirmClaimsService      firm-view.ts
  ops-service.ts       OpsClaimsService       ops-view.ts      ops-commands.ts
  documents.ts         ClaimDocumentsService  document-store.ts  file-type.ts
  recipients.ts        who is told of each event
  emails.ts            templates              outbox.ts        sending with retries
  sweep.ts             reminders, on_hold, targets, closing, retention
  sweep-schedule.ts    the timer
  routes.ts            firm, console and notices routes
  ops-grant.ts         the logic of the roles script
  services.ts          composeClaims()
apps/api/scripts/      ops-role.ts, storage-bucket.ts
supabase/migrations/20261231000000_insurance_claims.sql
```

---

### Task 1: The common base (serial; everything else waits for it)

**Files:** create `types.ts`, `config.ts`, `calendar.ts`, `machine.ts`, `services.ts`, `routes.ts` and `access.ts` with their final signatures (services answer `not implemented` until their task); modify `config/env.ts`, `webapp/services.ts`, `webapp/routes.ts`, `webapp/failure.ts`, `webapp/accounts.ts`, `compose.ts`, `server.ts`, `http/app.ts`, `deploy/production.env`, `deploy/pilot/pilot.env`. Tests: `tests/unit/claims-machine.test.ts`, `claims-calendar.test.ts`, `env.test.ts`, `webapp.test.ts`.

**Interfaces — produces:**

- `CLAIM_MOVES: readonly { from, to, actor: 'insured' | 'operations' | 'system', role: 'handler' | 'lead' | null, note: boolean }[]` and `findMove(from, to, actor)`. `handler` means the assigned handler or a lead. The 19 rows of the spec and N1–N9 of DN-15 §4, and nothing else.
- `CLAIMS_CONFIG = { version: '1.0.0', lateNoticeDays: 30, extendedReportingDays: 60, reviewWindowDays: 30, closeAfterDays: 30, humanContactBusinessDays: 1, coverageBusinessDays: 5, urgentCoverageHours: 24, statusUpdateBusinessDays: 10, infoDueBusinessDays: 10, reminderDays: [-2, 0, 3], reminderHour: 9, documentsMax: 10, documentMaxBytes, documentLinkSeconds: 300 }`, plus `claimsConfig(version)`.
- `isBusinessDay(day)`, `addBusinessDays(day, n)`, `newYorkInstant(day, hour)`, `daysBetween(a, b)`. Holidays: the eleven US federal ones, computed by rule, with the observed Friday or Monday.
- `ClaimRecord`, `ClaimBundle`, `ClaimChange`, `ClaimsRepository`, `DocumentStore`: as written in `types.ts`, which is the reference for Tasks 2 to 7.
- Environment: `CLAIMS_ENABLED` (`true` | `false`; unset means on in the debug modes, off in production), `CLAIMS_BUCKET` (default `claim-documents`), `CLAIMS_RETENTION_DAYS` (unset: nothing is purged).
- Failure codes `unprocessable` 422, `too_large` 413, `unsupported_type` 415, and `ClaimFailure(code: ClaimErrorCode, message)`, whose `error` in the answer is the contract's code.
- `MeResponse` gains `claimsEnabled: true` and `opsRoles` only when claims are on, and `opsRoles` only for who has any.

- [ ] **Step 1:** failing tests: `findMove` accepts exactly the listed rows (a table in the test, 19 states by 19 by 3 actors); `addBusinessDays('2026-12-31', 1) === '2027-01-04'`; `isBusinessDay('2027-07-05') === false` (observed); `newYorkInstant('2027-03-15', 9)` is `13:00Z` and `newYorkInstant('2027-01-15', 9)` is `14:00Z`.
- [ ] **Step 2:** implement `machine.ts`, `calendar.ts`, `config.ts`, `types.ts`; tests pass.
- [ ] **Step 3:** failing tests on the switch: with `CLAIMS_ENABLED=false` every claims route answers 501 `not_configured`, `/me` has neither field, `scheduleClaimsSweep` is not started, the bucket is not checked, and an organization can still be deleted. With it on, an outsider gets 404 on every `/orgs/:id/claims*` route and a person without an ops role gets 403 on every `/admin/claims*` route.
- [ ] **Step 4:** wire `composeClaims` into `composeWebapp` for both webapps; register the routes and add them to the coverage lists and `WEBAPP_PATHS` (`/notifications`, `/notifications/*`).
- [ ] **Step 5:** `npx tsc -b`, eslint, the touched tests, commit.

### Task 2: The two stores and the migration

**Files:** create `in-memory.ts`, `supabase.ts`, the migration, `tests/conformance/claims-repository.ts`, `tests/unit/claims-repository.test.ts`, `tests/integration/claims-database.test.ts`.

**Interfaces — consumes** `ClaimsRepository`, `CLAIM_MOVES`. **Produces** `new InMemoryClaimsRepository()` (with `clear()` and a sequence that restarts at 1) and `new SupabaseClaimsRepository(client)`.

Tables: the thirteen of DN-15 §6. RPCs: `create_insurance_claim`, `apply_insurance_claim_change(p_change jsonb)`, `add_insurance_claim_document`, `remove_draft_claim_document`, `log_claim_document_access`, `mark_claim_document_purged`, `enqueue_claim_messages(p_messages jsonb)`, `lease_claim_emails`, `settle_claim_email`, `read_claim_notices`, `set_insurance_claim_settings`, `grant_ops_role`, `revoke_ops_role`.

`apply_insurance_claim_change`, in this order: lock the row; compare the revision (`webapp_conflict:claim_changed`); for each move, find it in `insurance_claim_transitions` from the current state, check the actor (an `operations` move needs the role in `arca_ops_roles`, and a handler must be `assigned_to`), and the note when the row asks for one (`webapp_refused:claim_move`); a submission with a demand needs a `demand` document; take the case number when the claim leaves `draft` by submission; an approval checks `claims_lead` and computes `self_approved`; write patch, log, events, requests, proposals, notices and emails (`on conflict (dedupe_key) do nothing`); add 1 to `revision` unless `keepRevision`, and 1 to `firm_revision` when the firm can see the change (a move, its report, a request opened or ended). An `insured` actor is compared against `firm_revision`, everyone else against `revision`.

- [ ] **Step 1:** the conformance suite: create and read back; every allowed move applies and every other one is refused with nothing written; stale revision refused; the submission writes three log rows, the number `ARCA-CLM-2027-000001` and `reported_at`; two submissions at once burn one number; the tenth document of a report or of a request is accepted and the eleventh refused; a note saved by ARCA does not make the firm's next write fail; a second open request is refused; a document leaves only while in draft; approval by a handler refused, by the proposer who is a lead gives `selfApproved: true`; the same `dedupe_key` twice leaves one email; two leases at once never return the same email; exposure and queue queries.
- [ ] **Step 2:** the in-memory store passes it.
- [ ] **Step 3:** the migration and the Supabase store pass it over PGlite.
- [ ] **Step 4:** database tests: a direct `update` or `delete` as `service_role` is refused in every table; the triggers refuse a move outside the table, a change of `reported_at` and a delete even for the owner of the table; the log, the events and the access rows are append-only; RLS on with no policies; `insurance_claim_transitions` equals `CLAIM_MOVES`; `payment_executed = true` is refused; the grants of every function.
- [ ] **Step 5:** commit.

### Task 3: The firm's side

**Files:** `firm-service.ts`, `firm-view.ts`, `change.ts`; `tests/unit/claims-firm.test.ts`, `tests/integration/claims-firm-routes.test.ts`.

**Interfaces — produces** `FirmClaimsService` with `list`, `create`, `view`, `save`, `submit`, `convert`, `withdraw`, `answerInfo`, `requestReview`, `settings`, `updateSettings`, each `(user, orgId, …)` and answering the contract's type; and in `change.ts` `submission(claim, policies, now)` and `conversion(claim, demand, now)`, which Task 4 reuses.

- [ ] Policy attached: the one in force on the New York day; otherwise the last that ended; none, `claim_no_policy`. A store that cannot read policies answers 503, never `claim_no_policy`.
- [ ] Tests by role: owner and admin `full`; member `contributor` with the open request, no answers and no content; viewer `status`. Drafts are 404 for member and viewer. An id of another organization is 404.
- [ ] Tests of the submission: each missing field gives 422 `claim_incomplete` and names the fields; a date after today is refused; a demand without a document is refused; third party without a demand ends in `circumstance_noted`; `other` ends in `triage`; late notice at 30 days no, at 31 yes; policy ended 59, 60 and 61 days ago.
- [ ] Tests of the rest: conversion keeps `reported_at`; withdrawal allowed and refused by state; the review once, until day 30 included, only from `denied`; answering needs every item, and returns to `triage`, except in `response_active`.
- [ ] A test walks a whole claim and searches every answer the firm gets, `/orgs/:id/activity` included, for the reserve, the internal reason, the notes and the handler's address: none appears.

### Task 4: ARCA's console

**Files:** `access.ts`, `ops-service.ts`, `ops-view.ts`, `ops-commands.ts`; `tests/unit/claims-ops.test.ts`, `tests/integration/claims-ops-routes.test.ts`.

**Interfaces — produces** `ClaimsAccess.rolesOf(userId)`, `.requireAny(user, roles)`, `.requireContent(user, claim)`; `OpsClaimsService.queue`, `.exposure`, `.handlers`, `.detail`, `.log`, `.command(user, claimId, request)`. `ops-commands.ts` holds one function per command, `(context) => ClaimChange`, and `availableCommands(claim, roles, user)`, used for the view and for the refusal, so the two never disagree.

- [ ] Tests of the permission table of DN-15 §5, row by row and column by column, over the routes; an assigned handler who is reassigned loses the detail, the log and the links at once.
- [ ] Tests of each command: from every state it is offered in, it does what DN-15 §4 says; from every other, `claim_move_refused`; what a stage requires is asked on leaving it (reserve, triggered coverages and the three checks to leave `coverage_review`; an open proposal to approve; settlement to compute; payable to `payment_pending`).
- [ ] Payable: `10000 + 2500 + 500 - 3000 === 10000`; retention above indemnity + defense refused; above the limit without a note refused; `revise_settlement` keeps the previous amount in the log.
- [ ] The queue has no content: a test lists the keys of a row.

### Task 5: Documents

**Files:** `documents.ts`, `document-store.ts`, `file-type.ts`, `scripts/storage-bucket.ts`, `deploy/Caddyfile`, `deploy/activate.sh`; `tests/unit/claims-documents.test.ts`, `tests/unit/claims-file-type.test.ts`, `tests/unit/deploy-caddy.test.ts`, `tests/integration/claims-documents-routes.test.ts`.

**Interfaces — produces** `ClaimDocumentsService.upload(actor, claim, fields, file)`, `.remove`, `.link`, `.purgeExpired(now)`; `SupabaseDocumentStore(client, bucket)` with its own client and a 60 s timeout; `MemoryDocumentStore`; `npm run storage:bucket [-- --apply]`.

- [ ] `sniff(bytes)`: PDF `%PDF-`, JPEG `FF D8 FF`, PNG's eight bytes, DOCX a ZIP whose directory has `word/document.xml`. The type stored is the one found, not the one declared.
- [ ] The body is cut at 20 MB plus the form's overhead while it is read, never after; three uploads at once at most per process and 30 an hour per organization, then 429.
- [ ] Object first, row after; a refused row deletes the object. The access row is written before the link, and if it fails there is no link.
- [ ] Caddy: one handle, `@claim_upload` with method POST and path `/orgs/*/claims/*/documents /admin/claims/*/documents`, 21 MB, in the production and the pilot blocks. Every other request stays at 32 KB. `activate.sh` recreates the proxy when the Caddyfile changed.
- [ ] The memory store's links are served by a debug route, only in the debug modes.

### Task 6: Notices, emails and the timer

**Files:** `recipients.ts`, `emails.ts`, `outbox.ts`, `sweep.ts`, `sweep-schedule.ts`; `tests/unit/claims-notices.test.ts`, `claims-emails.test.ts`, `claims-sweep.test.ts`.

**Interfaces — produces** `ClaimRecipients.firm(claim)`, `.assignee(claim)`, `.leads()`, used by Tasks 3 and 4 through `change.ts`; `NoticesService.list(user)`, `.read(user, ids)`; `ClaimOutbox.flush()`; `sweepClaims(now): Promise<SweepReport>`; `scheduleClaimsSweep(run)` in the shape of `reconcile-schedule.ts`, first after 1 minute and then every 5.

- [ ] An email has the case number, what happened, the due date and a link to the claim. A test renders every kind and checks that no field of the report, the decision or a document appears, and that the subject of a decision does not say which.
- [ ] Owners always; admins with the switch; the claim contact by email, in the app only if a member; closed accounts skipped; one email per address.
- [ ] Reminders at 09:00 New York on −2, 0 and +3; after downtime only the latest due; `on_hold` on the day after the third; none of it for a request in `response_active` except the reminders and one notice to ARCA.
- [ ] Targets notified once; the coverage clock paused in `info_requested`; closing at `closes_on`; the purge deletes the file and keeps the row, and without `CLAIMS_RETENTION_DAYS` deletes nothing.
- [ ] Sending: retries after 1, 5, 15, 60 minutes and then hourly up to 24 attempts; then `[claims] email <id> given up (<error name>)`. One line per run: `[claims] sweep done …`.

### Task 7: Operations roles and what surrounds a claim

**Files:** `ops-grant.ts`, `scripts/ops-role.ts`, `webapp/organizations.ts`, `webapp/admin.ts`, `webapp/accounts.ts`; `tests/unit/claims-ops-grant.test.ts`, `tests/unit/webapp-service.test.ts`.

- [ ] `npm run ops:role -- <email> <claims_handler|claims_lead|underwriter> [--revoke] [--dry-run]`: like `admin:grant`; audited as `ops_role.granted` and `ops_role.revoked` with no organization. A closed account loses its roles.
- [ ] Asking to delete an organization, and approving it, is refused with 409 while a claim is open (any state but `draft`, `withdrawn`, `closed`).

### Task 8: Mock, pilot, debug clock and documentation of the API (serial, after 2 to 7)

**Files:** `debug/seed.ts`, `debug/tools.ts`, `http/openapi.ts`, `compose.ts`, `scripts/container-smoke.mjs` if it lists routes; `tests/integration/debug-mode.test.ts`, `tests/integration/claims-journey.test.ts`.

- [ ] The mock seed issues the demo firm's policy through the simulated payment and grants the ops roles to `handler@`, `lead@`, `underwriter@demo.arca.example`. In live-debug the simulated webapp seeds a policy in memory, never in Postgres.
- [ ] `POST /__debug/claims/advance` (`DebugAdvanceClaims`) moves the claims clock and runs the sweep; the reset clears claims, documents and the clock.
- [ ] The journey test, over HTTP in mock: report with a document, take, request, answer, coverage, decision, response, settlement, payable, resolve, close by the clock. Another for the circumstance, one for the denial and its review, one for the reminders until `on_hold`.

### Task 9: Review and rehearsal

- [ ] The full suite in three shards, typecheck and lint.
- [ ] An independent review of the branch (permissions and leaks; state machine and SQL; documents and proxy; timer and emails), each finding checked before it is fixed.
- [ ] Rehearsal on a local Supabase (`supabase start`, needs Docker Desktop: tell Jesús): the migration, the bucket script, the conformance suite against it, and the journey with real files; a public path, an unsigned address and an expired link must fail. The Caddyfile with the production image: 21 MB passes on the two upload routes and 33 KB fails elsewhere.
- [ ] Then the release, in the order of DN-15 §11.
