# Mira — Development Plan

**Product direction: Industry-agnostic AI receptionist platform**  
**Reference onboarding fixture:** Cambridge Painting (not a platform dependency)  
**Baseline:** Stable, working multi-tenant backend, confirmed by the developer; Mira-main source snapshot dated December 4, 2026  
**Approach:** Extend the existing multi-tenant platform; do not create a separate painting backend.

## 1. Objective and development rules

Mira should become a reusable customer service platform for service businesses. Cambridge Painting is a reference tenant for exercising dynamic estimates and document ingestion. Cambridge Plumbing is disposable demo data; there are no existing users or compatibility commitments. Design every shared capability for arbitrary businesses within the supported workflow model.

The receptionist should help callers naturally, not force them into booking. It must verify services, answer from approved client records, calculate non-binding estimates using backend rules, manage appointments, escalate to staff and redirect unsolicited marketing calls. The AI interprets and communicates; the backend authorizes, calculates and commits.

- Keep one Node.js/TypeScript/Express backend on Railway, Prisma/PostgreSQL database, Retell integration, Google Calendar integration and Twilio notification system.
- Provision a separate Retell agent, tools credential, inbound number and Google connection for each business using existing operator APIs.
- No second multi-tenancy project. Extend existing tenant isolation to every new record and operation.
- Build reusable features, not painting-specific database tables or hard-coded rates. Use client configuration for industry differences.
- Replace the current tool contract in place under `/api/retell/`. Maintain exactly one canonical contract and implementation. Remove superseded routes, handlers, schemas, prompts, fixtures and configuration after their replacements are working; do not maintain compatibility adapters or parallel API versions for demo tenants.
- Do not publish the supplied painting JSON unchanged: it points to proposed `/api/retell/painting/` endpoints and describes a single-business architecture. Remove the fixed business ID from shared tool arguments; resolve tenant identity server-side using authenticated agent/call context and existing credentials and routing. Reject inconsistent tenant claims.
- Complete each phase's acceptance tests before depending on it. Use a staging database and test phone/calendar; never use sample prices for real callers.

## 1.1 Shared product architecture and clean cutover

```text
Inbound call → tenant-bound Retell agent (shared template)
             → canonical Retell API → authenticated tenant context
             → shared domain services (catalogue, knowledge, pricing,
                appointments, notifications, leads)
             → tenant-scoped PostgreSQL records and provider connections
```

- One codebase, one schema, one set of tool names and one agent template. Separate agent instances and credentials are provisioning details, not separate implementations.
- Industry, business name, service IDs, input fields, units, prices, appointment types, hours, currency, timezone, location model (on-site, at-business, remote), customer contact requirements and staff terminology are configuration, not conditional branches for named businesses.
- Add feature capabilities and policies per tenant/service: estimates enabled, direct booking enabled, manual review, customer verification, transfer, reminders, service-area checks and lead capture. Disabled capabilities must not be offered by the agent. A business that never quotes or does not require a service address must still work.
- Use typed, declarative pricing components and validated conditions. Support flat, per-unit, hourly and manual-review pricing initially. No arbitrary spreadsheet formulas, code execution or industry-specific math in the voice agent. Add new reusable rule types only when a genuine need arises.
- Generalize workbook and DOCX templates: generic question IDs, optional domain-specific sections, explicit required fields conditional on enabled capabilities. Publish only tenant-approved records. Painting files are fixtures; create a second unrelated industry fixture with different units, timezone, booking and pricing policies.
- Generate a reusable agent template from the canonical tool schemas; provision tenant-specific greetings, approved contact details, knowledge and capability flags. Avoid painting-specific global instructions and hardcoded business identifiers. Use neutral terms such as staff follow-up; tenants can choose their own spoken terminology.
- Remove obsolete demo-specific code and tests as part of the feature that replaces them. Retain useful security, idempotency, OAuth, calendar locking and notification mechanisms. No rewrite simply for the sake of rewriting.
- Because there are no customers, prefer a clean coordinated schema/API/agent cutover rather than dual-write or backward compatibility. Verify environment before destructive operations; back up configuration and never delete production secrets or data indiscriminately. This plan authorizes design changes, not an actual database reset.

**Architecture acceptance gate:** onboard two fictional businesses in unrelated industries using the same backend, tool contract and agent template without changing domain source code. Exercise service retrieval, different price units, a no-estimate tenant, direct booking versus assessment booking, and cross-tenant denial. A new unsupported workflow may require a generic product extension; configuration cannot guarantee support for every conceivable business process.

## 2. Current implementation audit

The developer confirms that the backend is stable and working as intended after multi-tenancy updates. Feature-level details below are based on the supplied source snapshot. No separate baseline audit or multi-tenancy implementation phase is required.

| Capability | Current state | Next decision |
|---|---|---|
| Multi-tenancy | Complete and working (developer-confirmed); migration `202612030001_multi_tenant` | Reuse; regression-test new features across two tenants |
| Business provisioning, hashed API keys, agent/number routing | Implemented | Reuse operator endpoints |
| Google OAuth and calendar isolation | Implemented, one selected calendar per business | Reuse; do not add multi-calendar scheduling now |
| Tenant-scoped database and locking | Implemented | Extend composite foreign keys, RLS and business/calendar lock order |
| Service matching | Existing alias matcher returns one verified service or ambiguity | Extend for multiple services, partial matches and source versions |
| Business information | Existing structured tenant configuration | Extend with verified question-specific retrieval |
| Pricing | Single nullable price per service | Add versioned rate components, inputs and calculation engine |
| Availability | Date required, one service, up to three slots | Add earliest/range search, appointment types and expiring slot IDs |
| Booking | Existing create, idempotency, locking and recovery | Reuse commit/recovery logic; adapt to prepared actions |
| Lookup/reschedule/cancel | Not implemented in inspected appointment service; status enum only CONFIRMED | Add authorization, lifecycle and provider update/delete support |
| SMS | Booking confirmation outbox/worker, opt-in; shared platform sender | Extend for changes, reminders, opt-out and delivery tracking |
| Leads | Existing create lead | Extend for project scope, estimate link and staff follow-up |
| Client files | Excel and Word templates supplied; no importer found | Build validated ingestion and publishing |
| Retell painting flow | Draft JSON supplied; 21 proposed tools | Adapt URLs, schemas, startup context and routing; test import |
| Dashboard, owner login, billing | No frontend in supplied repository | Defer until pilot validates the core product |

## 3. Implementation order

| Phase | Deliverable | Priority | Depends on |
|---|---|---|---|
| 1 | Tenant-scoped client configuration and document ingestion | P0 | Existing stable platform |
| 2 | Verified service and business knowledge tools | P0 | 1 |
| 3 | Deterministic estimate engine | P0 | 2 |
| 4 | Complete appointment management | P0 | 1–2; estimates optional for booking |
| 5 | SMS lifecycle, staff follow-up and marketing controls | P0 | 3–4 |
| 6 | Retell integration and natural conversation | P0 | Incremental from 2; final after 5 |
| 7 | Reliability, security and live pilot | P0 | 1–6 |
| 8 | Dashboard, self-service onboarding and commercialization | P1/P2 | Successful pilot |

P0 = required before full pilot; P1 = after pilot; P2 = scale/commercial work. Phase numbers are dependencies, not fixed dates. Appointment development can run alongside pricing once client data is modeled.

## Phase 1 — Client configuration and approved document ingestion

**Implementation status:** Phase 1 is implemented in the backend and exercised with synthetic tenants and disposable PostgreSQL. The operator confirmed that all five Retell tools and the post-call booking confirmation SMS work in the Railway test deployment. The private operator workflow and file templates are in [configuration-import.md](configuration-import.md).

First define the canonical shared tool contract and tenant capability schema; replace old schemas as each feature lands. The backend and multi-tenancy are complete. Do not reopen them as standalone workstreams.

### 1.0 Minimal integration setup (part of Phase 1)

- [x] Verify signed startup, service retrieval, availability, appointment creation, lead capture, and post-call booking confirmation SMS in the Railway test deployment. Result reported by the operator.
- [ ] Record the staging database isolation check and confirm routing on the dedicated inbound number if the smoke test ran in the Retell browser tester.
- [x] Refactor the proposed painting API contract into one canonical `/api/retell/` contract using existing authenticated tenant resolution, signed call context and agent/number binding. Retain the required `get_business_information` startup context operation; replace obsolete schemas directly.
- [x] Generate new tool schemas from backend Zod definitions and extend the existing schema generator and OpenAPI documentation and replace superseded schemas. Add targeted contract and tenant-isolation tests as each feature is implemented.
- [x] Run relevant regression tests with each change; this is routine release protection, not a new backend stabilization phase.

**Integration files:** `src/app.ts`, `src/integrations/retell/retell.routes.ts`, `retell.adapter.ts`, `scripts/retell-schemas.ts`, `src/docs/`.

### 1.1 Data model

- [x] Extend `prisma/schema.prisma`, `src/types/domain.ts`, repositories and store implementations. The existing business and service tables carry the current projection. Configuration versions hold validated pricing, appointment and area records, with linked service profiles and knowledge entries. Import batches and source records hold provenance and originals. Activation records audit publish and rollback.
- [x] Map workbook service IDs (S001 etc.) to existing internal service IDs; existing `Service.id` is globally unique. Make external IDs unique per tenant and use tenant-bound relationships. No demo-record ID preservation is required; maintain referential integrity in the new schema.
- [x] Add active version pointers, approval status, source hash, source row/section, effective dates and audit fields. Publish related configuration and knowledge atomically under the existing business lock. Retain prior snapshots for estimates, audit and rollback.
- [x] Use coherent schema migrations (including removals where appropriate) with composite tenant relationships, indexes, RLS and restricted grants consistent with the existing multi-tenant migration. Update real and test stores. No public access to imported files or tenant data.

### 1.2 Excel importer

Use `Cambridge_Painting_Sample_Pricing.xlsx` as a schema fixture, not approved commercial data. Implement a private operator CLI first using a reviewed Node XLSX parser; admin HTTP upload can follow later. Store original files as bounded private PostgreSQL records.

| Data tab | Purpose |
|---|---|
| Business Info | Timezone, currency, approval versions, contacts, pricing and booking policy |
| Services | Stable service references, aliases, inclusions/exclusions, restrictions |
| Pricing | Fixed/per-unit/hourly components, low/high rates, exact units and effective dates |
| Quote Inputs | Required quantities, allowed values, bounds and approved defaults |
| Adjustments | Ordered conditions, affected rate IDs and stacking rules |
| Appointments | Approved appointment types, duration, buffers and booking policy |
| Business Hours | Map weekday names to existing ISO weekday windows |
| Service Areas | Supported city/postal prefix and service-specific restrictions |

- [x] Ignore `Start Here`, `Rate Audit`, `Quote Check`, `Math Tests` as production data. They include intended formulas for internal checks; reject formulas in imported data cells, never execute workbook formulas. Read Math Tests as test fixtures only.
- [x] Validate headers, types, exact decimal values, foreign keys, duplicate IDs, ambiguous aliases, dates, overlapping rates, units, required fields, adjustment ordering/stacking and appointment rules. Blank means unknown, not zero or false. Validate approved calendar references against the tenant's existing selected calendar; never use `DEMO_CALENDAR` in production.
- [x] Reject unsupported formula/rule types, macros, unsafe archive contents, oversized uploads and ambiguous input. Stage errors with row-level feedback; failed imports leave the previous active version unchanged.
- [x] Require documented client approval before live activation; prevent demo/sample records from being promoted by merely toggling a flag.

### 1.3 Word importer

- [x] Parse the heading and question/answer structure of `Cambridge_Painting_Business_Knowledge.docx` with a reviewed Node DOCX parser. Preserve IDs such as FAQ01, service references and approved answer text. Exclude `[NOT PROVIDED]`, instructions, unapproved text and questions without answers.
- [x] Match knowledge version to the workbook. Structured configuration wins for rates, service eligibility, contacts, hours and scheduling. Conflicting descriptive policies block publication or return conflict; never let the LLM choose.
- [x] Add authenticated preview, validation, approval/publish and rollback CLI commands. Separate operator access from receptionist tools keys.
- [x] Produce an approved answer-only DOCX for optional Retell KB upload. Backend is authoritative; attach only the matching tenant/version and remove stale KBs. Do not attach the supplied empty template.

**Implemented modules:** `src/modules/configuration/`, `src/modules/knowledge/`, `scripts/import-business.ts` (new). Extend operator routes only if needed.

**Acceptance evidence:** Automated PostgreSQL tests cover two unrelated businesses, tenant isolation, invalid imports, approved knowledge search, rollback, and rejection of fixture publication in live mode. The operator confirmed the staging Retell and SMS workflow above.

**Done when:** a second unrelated business can be configured using the same generic templates without code changes, sample workbook loads in staging, invalid imports fail atomically, an approved test DOCX can be searched, rollback works, tenant A cannot read tenant B's sources, and production cannot activate fixtures.

## Phase 2 — Verified services and business knowledge

**Implementation status.** The backend and shared tool contract are implemented. Hosted staging and inbound phone acceptance remain open.

- [x] Extend the service matcher to distinguish intentional multi-service requests, partial coverage, ambiguous candidates, unsupported requests, and an unavailable catalogue.
- [x] Implement verified service, coverage and knowledge retrieval with structured facts and gap records. The Phase 6 endpoint map lists the consolidated tools.
- [x] Return approved sources and version metadata. Caller FAQ lookup uses normalized approved question phrasings, with optional `Also ask` entries in the same v1 document. Use staff assistance when approved facts are missing, conflicting, or unavailable.
- [x] Verify service-specific location rules and issue five-minute tokens bound to tenant, call, scope, normalized location, and publication revision. A rollback creates a new revision, even when it restores the original version ID.
- [x] Deduplicate gaps, omit personal details, and add tenant-scoped operator review through `list-knowledge-gaps`. Reviewed answers use the existing publication workflow.
- [ ] Apply the migration and canonical tool definitions to the Railway and Retell staging environment. Exercise approved facts, missing knowledge, coverage, and tenant routing on two dedicated inbound numbers. Verify the applicable booking and lead paths. [Staging instructions](retell-setup.md)

**Tests:** cupboards -> cabinet candidate; bedroom repaint -> wall candidate; cabinets plus walls -> both; unapproved deck work -> no unsupported promise; unavailable warranty -> no fabricated answer; unrelated tenant knowledge -> denied; document instruction injection -> treated as data.

**Automated evidence.** Unit and signed HTTP tests cover question variants, conflicting answers, geographic rules, token binding, generated Retell definitions, and stale reads. The disposable PostgreSQL suite exercises publication, rollback, signed calls for painting and bicycle fixtures, and tenant isolation for services, knowledge, and gaps.

**Done when:** a caller can ask about services, preparation, payment, warranties or hours and receive only supported facts; all knowledge tests pass before adding prices.

## Phase 3 — Dynamic, non-binding estimates

**Implementation status.** The shared backend, migration, and canonical tool definitions are implemented and verified locally. Hosted staging acceptance remains open.

- [x] Add `src/modules/pricing/` with requirements lookup, quote input and context validation, pure exact arithmetic, and transactional persistence. Add `PricingContext`, `PricingContextService`, `Estimate`, and `EstimateLine` with tenant-scoped relationships, RLS, and restricted grants.
- [x] Implement pricing requirements and `calculate_estimate` on the signed Retell API. Phase 6 exposes requirements through `resolve_service_request`. Verify the entire project and use the approved workbook for fields, rates, and policies. Return approved questions for recoverable input gaps and staff-review outcomes for unsupported pricing.
- [x] Calculate fixed, per-unit and hourly low/high components across services. Apply approved ordered adjustments, project minimum and explicit tax policy. Use the approved project rounding rule and the configured currency. Expired, incompatible and republished contexts cannot produce a range.
- [x] Persist raw and resolved inputs, exact line provenance, assumptions, publication revision, source rows and hash, and tax and total amounts. Each estimate is non-binding and requires staff review. Concurrent identical retries share one result. The tenant-scoped estimate ID is available for future staff follow-up.
- [x] Test S001 walls, S002 cabinets, S003 exterior, and a bicycle business with fixed and hourly components, another currency and timezone, no location requirement, and disabled and staff-only cases. The sandbox wall case produces $624–$1,040 from 416 square feet at fictional rates of $1.50–$2.50. The cabinet case prices doors and drawers separately.
- [x] Update the canonical schemas, API examples, workbook policies, and shared Retell estimate wording. Every successful range is preliminary, non-binding, based on supplied details, subject to change, and requires staff review before an official quote.
- [ ] Validate the hosted Railway migration, Retell tool import, dedicated inbound routing, and spoken estimate handling on staging. [Staging steps](retell-setup.md#railway-and-retell-staging-acceptance)
- [ ] Compare against the original Cambridge Painting workbook when available. The three local smoke-test copies contain the same seven Math Tests cases. All seven expected results were independently calculated from the input cells and included in the generated sandbox regression fixture. The original workbook has yet to be located.

The additive migration `202612050001_pricing` creates the four pricing tables. On an isolated database, run `npm run db:deploy` before enabling the tools. The pricing repository uses the shared business lock and a transaction to keep publication, call ownership, idempotency, and estimate lines consistent. Contexts expire within five minutes and sooner when the applicable rate date or verified area proof expires.

**Local validation.** `npm test` passed 211 tests. `npm run test:database` passed 32 tests on disposable PostgreSQL, including signed requests, tenant isolation, concurrent retries, transactional recovery, publication and rollback, and an upgrade with existing bookings. The build, TypeScript check, Prisma validation, and Retell schema generation passed. [API contract](api.md#non-binding-estimates) · [Workbook policies](configuration-import.md#approving-estimate-policies)

## Phase 4 — Complete appointment management

**Implementation status.** The shared backend, migrations, signed tool contract and local acceptance tests are implemented. Phase 6 upgrades the verification flow to a private SMS confirmation page. Hosted Railway, Retell, Calendar and Twilio acceptance remains open. [Booking recovery](booking-recovery.md)

**Local validation.** `npm test` passed 214 tests. `npm run test:database` passed 44 tests on disposable PostgreSQL, including a populated Phase 3 upgrade, signed calls for two industries, tenant isolation, and calendar write recovery. The build, TypeScript check, Prisma validation and Retell schema generation passed.

**Design decisions.** Published type policies determine booking and change permissions. Missing change permission requires staff. A slot is an offer, and a prepared action is an exact proposal with a five-minute maximum lifetime. External mutations are journaled before dispatch. Recovery verifies the original provider resource and operation metadata. Appointment history records change-notification intents for Phase 5.


Reuse `src/modules/appointments/availability.service.ts`, `appointment.service.ts`, `booking-lock.ts`, existing booking attempts and `src/integrations/google-calendar/`. Do not bypass existing locks or create a second booking database.

### 4.1 Appointment types and availability

- [x] Separate project service from appointment type: a cabinet project may need a 45-minute estimate visit rather than a painting job booking. Use approved duration/buffers/lead time, not the old service duration blindly. Allow arbitrary configured appointment types, including consultations, direct service bookings and assessments; initially support one selected calendar per tenant.
- [x] Extend availability to earliest, date and date-range search within tenant horizon; use tenant timezone, hours, notice, provider free/busy and persisted reservations. Keep results bounded (up to three), query efficiently and never invent availability on outage.
- [x] Issue short-lived slot IDs bound to tenant, call, type, services, location, time and relevant config version. Recheck under lock on commit.

### 4.2 Prepared actions and new bookings

- [x] Add `PreparedAction` / action attempt records with tenant/call ownership, action type, frozen validated payload, request ID, expiry, consent and result state. Implement `prepare_action` and `get_action_status`.
- [x] Require explicit confirmation of exact action; validate evidence from authenticated call context rather than trusting a model boolean alone. If reliable evidence is unavailable, use staff fallback. Invalidate or replace preparation on caller correction/withdrawal. Never let a token authorize a different action or scope.
- [x] Adapt appointment creation to consume prepared action tokens and use existing booking service/idempotency/recovery. Return success only after authoritative commit.

### 4.3 Existing appointment verification and lookup

- [x] Implement private customer verification and verified lookup, now exposed by `access_appointments`. Require consent for a one-time verification SMS to a matching on-file number, a neutral response, expiry, limits per tenant/call/number, and short-lived authorization scoped to the verified tenant and call. The caller proves possession in the private browser flow and can request staff assistance.
- [x] Return minimal authorized appointment details; never disclose other customers' records.

### 4.4 Reschedule and cancel

- [x] Extend appointment status/state/version and audit history. Add calendar update/delete support to `calendar.types.ts` and implementation, plus fake providers. Handle provider failures, uncertain outcomes and reconciliation. Preserve original appointment if new slot cannot be secured; never claim changes before consistency is verified.
- [x] Implement rescheduling and cancellation via prepared actions. Revalidate customer authorization, appointment version, policy and slot under existing business/calendar locks. Use durable operation IDs; repeated requests return the recorded outcome.
- [x] Reconcile provider and database divergence before retrying. Avoid blind repeats after timeouts. Cancel pending old reminders and queue authorized change notices transactionally.

**Tests:** two callers compete for same slot; earliest search with no date; tenant timezone and DST; disconnected calendar; stale/expired token; changed mind; wrong tenant/customer; reschedule conflict preserves original; duplicate cancellation; provider succeeded but response lost; process restart recovery.

**Done when:** a caller can book, verify, find, reschedule and cancel approved visits safely, with no double booking or cross-tenant leakage. The shared booking workflow works for distinct tenant configurations.

## Phase 5 — Notifications, staff follow-up and marketing

**Implementation status.** Phase 5 is implemented locally. The Phase 5 contract originally had 21 generated definitions. Phase 6 consolidates those tools. Signed integration tests and disposable PostgreSQL cover the two unrelated tenant fixtures, a populated upgrade through Phase 5, and provider failure cases. Hosted Railway, Twilio, and Retell acceptance remains open. [Staging verification](end-to-end.md#phase-5-staging-acceptance)

**Local validation.** Node 24 passed 202 unit and HTTP tests and 49 disposable PostgreSQL tests, including migration deployment and populated upgrade checks. TypeScript, the production build, Prisma schema validation, Retell schema generation, and OpenAPI contract tests passed. The Windows test runs used Vitest’s runner config loader. No live provider tests were performed.

### 5.1 SMS lifecycle

- [x] Queue booking, change, cancellation, and reminder notifications with appointment commits. Track separate consent for tenant-specific appointment updates and each appointment reminder.
- [x] Schedule reminders from appointment time and invalidate old revisions. Verify consent, the appointment revision, and the current published policy before dispatch.
- [x] Support signed voice withdrawal and Twilio STOP and START. A verified newer START lifts the block for the shared sender and requires fresh consent for each affected business.
- [x] Track provider acceptance and delivery separately. Reconcile exact provider outcomes, retry confirmed rate-limit rejections, and use a ten-minute fallback for missing Retell call-end events.

### 5.2 Leads and staff handoff

- [x] Use prepared actions for lead capture and staff follow-up. Store caller-authorized callback contact and tenant-checked references. Expose durable outcomes through `get_action_status`.
- [x] Add the authenticated staff queue, status history, and notification review. Send to published staff destinations, support approved callback expectations, and gate transfer on the published destination and hours plus a staging attestation.

### 5.3 Marketing and safety

- [x] Log tenant-scoped, multi-intent classifications with signed confirmation for solicitation and later corrections. Enforce restrictions on customer mutations and transfer, and use the approved marketing address when configured.
- [x] Add staff handling for complaints and human assistance. Return generic immediate safety guidance and update the shared agent instructions.

**Done when:** consent, STOP, rescheduled reminders, duplicate events, failed notifications, marketing classification and crew escalation are tested end-to-end. No false claims that an SMS was delivered or a staff member notified.

## Phase 6 — Retell agent integration

Use `Cambridge_Painting_Retell_Agent.json` as a requirements reference for a single reusable Retell agent template, not a verified deployable export or a business-specific production flow.

- [x] Normalize Canadian coverage and verify that an equivalent province name or code works across area verification, estimates, and appointment eligibility.
- [x] Enable private consented SMS links for existing customer verification. Exercise appointment creation, changes, recovery, and cross-tenant denial through the signed contract with disposable PostgreSQL and mocked providers.
- [x] Profile all 21 endpoints locally and remove redundant call-context writes, number routing loads, and the duplicate Calendar conflict query on creation. [Local measurements](end-to-end.md#phase-6-retell-tool-timing)
- [x] Make prepared-action confirmation recoverable after interruptions and accept clear conversational replies after the full readback. Verify signed transcript binding, explicit corrections and refusals, separate SMS consent, and duplicate mutation handling in local tests. Record failures with request IDs and fixed reason codes.
- [ ] Verify the revised readback and interruption handling on an unpublished staging voice agent. [Phone acceptance scenarios](end-to-end.md#appointment-lifecycle-acceptance)
- [ ] Verify link receipt and browser confirmation on a real inbound staging call, then confirm creation, reschedule, cancellation, and staff fallback using a dedicated test Calendar and Twilio sender.
- [x] Consolidate the local signed Retell API to 11 routes, with strict generated schemas, server-side policy, and one prepared-action commit. Reuse the existing tables and lock order. [Refactor measurements](end-to-end.md#phase-6-backend-refactor)
- [x] Accept verified service IDs for estimate and booking resolution. Validate the full scope against the current tenant publication before applying pricing or coverage rules. [API contract](api.md#non-binding-estimates)
- [ ] Create or replace an unpublished test agent from the shared template; retire disposable demo agents as needed. Confirm the workspace supports the draft node types/models/settings and let Retell assign actual IDs.
- [ ] Replace all proposed painting tool URLs with canonical `/api/retell/` URLs and regenerate argument schemas from backend. Inject business display name, greeting, locale, timezone, enabled capabilities and approved routing during provisioning; resolve identity server-side. Configure dedicated tools key, correct agent ID and inbound test number. Keep secrets outside source control; rotate any genuinely exposed credential.
- [ ] Add mandatory startup business-information call before other tools; verify its success. Keep fixed tenant context throughout the call.
- [ ] Attach only resolution, knowledge, estimates and availability to general customer assistance. Route private access, policy, opt-out, preparation, commit and recovery through dedicated function steps. Use prepared-action tokens; reset them on corrected details or intent changes. Do not enable global Flex Mode without testing.
- [ ] Tune speech while waiting: short relevant acknowledgment, no repeated filler or premature outcomes. Ask only missing questions, allow interruptions, corrections and multiple requests. Do not pressure bookings. Test colloquial voice and interruption handling.
- [ ] Handle all tool statuses including no slots, missing knowledge, ambiguous services, manual quote, unknown action outcome and outages. Use `get_action_status` before retrying uncertain mutations.
- [ ] Attach matching approved KB only after indexing. Replace fictional transfer number with approved E.164 number, verify marketing email and transfer availability. Review recording notice, retention and PII settings (draft stores everything; contact memory off). Exercise the private confirmation and staff fallback on the staging agent.
- [ ] Test each tool individually, then run simulated calls and staging phone calls. Verify capability-based fallbacks, then cut over the backend and agent together with the previous matched versions available for rollback.

**Done when:** the 11-tool backend and matching agent pass hosted acceptance on two sandbox tenants, with safe fallbacks for disabled capabilities, verified outcomes and recovery, and measured caller wait times. Local backend checks complete the refactor work package. The agent integration and hosted Phase 6 acceptance remain open.

## 4. Canonical Retell API map

| Tool | Responsibility |
|---|---|
| `get_business_information` | Startup, refresh and approved structured facts |
| `resolve_service_request` | Verified services, requested details, coverage and pricing requirements |
| `search_business_knowledge` | Approved answers and automatic gap recording |
| `calculate_estimate` | Deterministic non-binding range |
| `check_availability` | Eligible times and scoped reschedule search |
| `access_appointments` | Consented private verification, grants and appointment pages |
| `prepare_action` | Freeze or withdraw an appointment or staff proposal |
| `commit_action` | Execute the confirmed stored proposal |
| `get_action_status` | Recover an uncertain durable outcome |
| `handle_call_policy` | Live marketing, correction, safety, complaint and transfer decisions |
| `record_sms_opt_out` | Apply explicitly confirmed SMS withdrawal |

## Phase 7 — Production reliability and pilot launch

Security and reliability are continuous requirements, not work to postpone until this phase.

- [ ] Add tenant-aware rate limits, safe logs, request correlation, provider timeout/retry policies, health checks, alerting and operational runbooks. Retain signature timestamp validation and credential permissions; never log keys, transcripts, OTPs or unnecessary customer details.
- [ ] Extend unit, API, database, migration, concurrency and live tests. Use fake providers for reproducible failure scenarios; use staging credentials for live acceptance. Run the canonical contract tests and tenant isolation tests before every release.
- [ ] Test two tenants with overlapping service IDs, identical customer phone numbers and booking request IDs. Try wrong keys, swapped agent/number, stolen tokens, cross-tenant file imports, wrong calendar and revoked credential. All must fail safely. Check version changes while calls are active.
- [ ] Run the same shared tools for two unrelated business configurations, including a tenant with quoting disabled and one without a service address requirement. Run at least these pilot scenarios: information-only call; walls/cabinets/exterior estimates; combined services; incomplete inputs; unsupported request; earliest appointment; booking conflict; verified lookup/change/cancel; marketing pitch; legitimate supplier; complaint; human request; mid-call change; provider outage; missed call; duplicate webhook; SMS opt-out.
- [ ] Implement missed-call recovery or a documented staff queue; do not send unsolicited SMS. Define staff escalation response ownership, approved hours, privacy/retention and incident handling before launch.
- [ ] Obtain actual client-approved Excel and DOCX, business details, service coverage, rate/tax policies, appointment duration/rules, marketing email, staff contact, transfer number and recording/SMS policy. The provided workbook is fictional; the provided DOCX has unfilled answers. These block real estimates and verified live business responses.
- [ ] Deploy schema migrations after backup and staging validation, with a rollback plan for the application and schema. A coordinated cutover is sufficient; no parallel legacy routes. Demo records may be reset after verifying the target environment contains no real data. Enable the agent only after tool credentials, tenant routing and Google access are confirmed. Use controlled live calls first and retain staff fallback.
- [ ] Track pilot metrics: verified-answer correctness, numeric estimate correctness, booking/change accuracy, duplicate mutations, cross-tenant access, fallback rate, latency, call duration, cost per call, lead quality and SMS state. Require zero known cross-tenant disclosures, duplicate bookings or unsupported price claims in acceptance tests. Define latency/cost targets from measured staging data rather than inventing benchmarks.

**Pilot launch gate:** client approval, safe handling of every enabled tool, two-tenant regression pass, successful staging phone tests, staff handoff tested, real calendar and messaging setup verified, and rollback owner identified. Disable numeric quoting or self-service appointment changes if their prerequisites are incomplete; disclose these as limited pilot features, not completed functionality.

## Phase 8 — Dashboard and commercial rollout (after pilot)

- [ ] Introduce business owner login, tenant memberships and role-based authorization through existing principal/permission extension points. Do not expose the operator key or database privileged role to browsers.
- [ ] Build tenant dashboard: appointments, calls/summaries, leads and staff tasks, estimates, SMS history, knowledge gaps, analytics and business settings.
- [ ] Add approved configuration uploads with validation preview, revision history, approval and rollback; optionally automate Retell KB synchronization. Add self-service Google connection using existing OAuth framework.
- [ ] Add tenant-specific notification sender options, staff roles and multiple calendars only when client needs justify them. Existing backend supports one calendar per tenant; multi-calendar is a separate capability, not unfinished multi-tenancy.
- [ ] Add onboarding workflow, subscription and usage tracking, Stripe billing, marketing website, demo agent and support system. Keep pricing and operational decisions grounded in measured pilot costs and demand.

## 5. First development sprint — exact starting sequence

1. Define the canonical tool contract and tenant capability model; identify obsolete demo-specific code to remove. Start the client configuration data model: map the eight workbook data tabs to existing tenant-scoped models and define version/approval records.
2. Add configuration/version/pricing/knowledge schema migrations and repositories; update the test store.
3. Replace the existing tool contract and route skeleton to existing authentication as needed for ingestion and read-only tools. Add targeted startup-context and wrong-tenant tests. Do not connect the draft agent to unsupported endpoints.
4. Build the private Excel import CLI; parse the eight data tabs, ignore audit tabs, validate and stage. Test against the supplied workbook and malformed copies.
5. Implement DOCX approved-answer extraction and publish/rollback.
6. Implement service matching and verified information tools. Connect those read-only tools to a staging painting agent and test a real information-only conversation.
7. Move to the estimate engine. Do not start dashboard, billing or a separate painting backend in this sprint.

Suggested first pull requests: (1) configuration schema and repositories, (2) canonical contract and targeted integration tests, (3) Excel importer, (4) Word importer and publication, (5) service/knowledge tools, (6) pricing engine. Each PR should have migration notes where relevant, tests, and no hard-coded client credentials or prices.

## 6. Sources, assumptions and limitations

Reviewed: `Mira-main.zip` (backend source, migrations, docs, tests), `Cambridge_Painting_Setup.md`, `Cambridge_Painting_Railway_API_Contract.json`, `Cambridge_Painting_Retell_Agent.json`, `Cambridge_Painting_Business_Knowledge.docx`, `Cambridge_Painting_Sample_Pricing.xlsx`, `Pasted text.txt` and `Pasted text (2).txt` (prior roadmap and service/knowledge requirements).

The earlier setup/contract assumed one business. The developer has clarified that Cambridge Plumbing is a disposable demo and there are no users; no backward compatibility is required. This plan intentionally supersedes that assumption based on the supplied code and the developer's confirmation that multi-tenancy is complete and the backend is stable. Canonical routes, proposed table names, CLI-first onboarding, one-calendar pilot and phase ordering are design recommendations, not existing implementation claims. Exact import libraries, tax policy, client-approved rates and retention/verification settings still need approval or engineering validation. No code was modified, tests were not run, and no live Railway, Retell, Google or Twilio configuration was verified in preparing this plan. The working baseline is accepted based on the developer’s confirmation; new features still require targeted testing before release.
