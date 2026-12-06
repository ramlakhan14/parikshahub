# ParikshaHub — Solution & Architecture Document

## 1. Problem Understanding & Derived Requirements

ParikshaHub serves the Saptagiri State Recruitment Board (~900,000 applicants, ~3,200 posts, 450 centres across 30 districts, 3 shifts over 2 days). Rather than optimizing for UI polish, the engineering core is designed around **strict invariants under partial failure, concurrency, crash-restarts, out-of-order arrivals, and peak read traffic**.

### Derived Requirements
1. **Idempotent Financial Ledger**: Every exam fee (₹500 / ₹0 waiver) and key objection fee (₹100/question) must have a unique idempotency constraint `(applicant_id, purpose, reference_id)` and a monotonic state machine (`INITIATED -> PAID -> REFUNDED`). Refunds for upheld objections are enforced via `UNIQUE (objection_id)`.
2. **Deterministic, Capacity-Safe Seat Allocation**: Allocation runs in a strict deterministic order `(applied_at ASC, applicant_id ASC)` inside a database transaction with `FOR UPDATE` row locks and hard PostgreSQL `CHECK (allocated_seats <= total_seats)` and `CHECK (ground_floor_allocated <= ground_floor_seats)` constraints.
3. **Targeted Reassignment Without Collateral Disturbance**: When a centre cancels 3 days before the exam, only candidates assigned to that centre are moved; all other candidates retain their exact `(centre_id, shift_id, seat_number)`. Superseded admit cards are immediately invalidated everywhere (including QR checks), and reissued cards receive priority `10` to jump ahead of bulk jobs (`priority=1`).
4. **Resumable, Deduplicated OMR Ingestion & Non-Blocking Quarantine**: Hubs upload batches via chunked resumable sessions (`upload_sessions`). Sheets are deduplicated by `UNIQUE (image_sha256)` and `UNIQUE (applicant_id, shift_id)`. Corrupt PNGs are quarantined (`CORRUPT_QUARANTINED`) with alerts; unreadable OMR sheets go to `NEEDS_REVIEW` without blocking healthy sheets.
5. **Versioned Answer Keys, Normalisation & Provenance**: Keys and normalisation parameters are immutable versioned data rows (`key_version`, `norm_version`), never hardcoded logic. Every mark traces back to `(sheet_id, image_key, key_version, norm_version)` and exposes a candidate-visible diff between provisional and final scores.
6. **Exact Publication Minute & Independent Read Model**: Result lookups are served from an isolated CQRS read model + Redis cache that enforces `systemClock.now() >= published_at` and continues serving at peak load even if scoring/allocation services are stopped.
7. **Post-Publication Corrections & Durable Department Webhooks**: Any post-publication fix creates a numbered revision (`revision = 2, 3, ...`) with a mandatory reason. Departments receive HMAC-SHA256 signed webhooks via a durable retry queue capable of surviving 24h downstream outages.
8. **Channel Reliability Without Duplicates**: Candidate notifications deduplicate on `(candidate_id, event_type, revision_id, channel)`. SMS respects the 100 msg/s rate limit via a Redis token bucket; silent 2% SMS drops are detected when delivery receipts miss their SLA window and automatically fall back to WhatsApp.
9. **Rebuildable Merit History & Injectable Clock**: Merit lists can be deleted and deterministically reconstructed from immutable scoring/revision logs; all deadline/publication checks use an injectable system clock.
10. **Strict Candidate Privacy**: Candidate-scoped endpoints enforce JWT ownership checks (`req.user.applicantId === params.applicantId`) at both gateway and service boundaries.

---

## 2. Conflicts & Open Questions Resolved

| Conflict / Open Question | Stakeholders Pulling Apart | Decision & Rationale |
|---|---|---|
| **Gateway callback vs status query disagree** | Finance vs Payment Gateway | **Conservative settlement**: If *either* callback or active status poll confirms `SUCCESS`, settle `PAID` once (never downgrade `PAID` to `FAILED`). If callback says `FAILED`, actively poll status before failing. |
| **When must scoring/publication wait for the 3,000 unreadable sheets?** | Scanning Agency vs Board Chairman (Invariant 6) | **Scoring does NOT wait; Publication DOES wait.** Readable sheets (8.97L) are scored immediately in parallel while 3,000 unreadable sheets sit in `NEEDS_REVIEW`. Result publication (`POST /api/results/publish`) is strictly blocked (`409 Conflict`) until every valid non-absent, non-corrupt-voided sheet is resolved and scored (because shift mean $\mu_s$ and std $\sigma_s$ depend on the full cohort). |
| **What happens when attendance arrives late & marks a scanned sheet ABSENT?** | District Hubs vs Board Chairman | **Flag & exclude before publication**: Late `ABSENT` updates atomically transition any matching sheet to `ABSENT_ANOMALY`, void its provisional score, and raise an audit alert so an absent candidate's sheet never enters merit ranking. |
| **SMS vendor 100/s cap & silent 2% drops vs 30-min SLA & no duplicates** | IT Cell vs Candidates | **Token-bucket throttling + Receipt SLA Fallback**: A Redis token bucket caps SMS at 100/s (queuing excess safely instead of dropping on 429). Any `SENT` SMS lacking a `DELIVERED` receipt after the receipt SLA window triggers a one-time fallback to WhatsApp (`channel='WHATSAPP'`), guaranteeing ≥1 channel without duplicating on the same channel. |
| **3-day-prior centre cancellation: re-run all 9L or move only 900?** | Controller vs Candidates | **Targeted move only**: Re-running 9L would disturb 8.99L innocent candidates who already downloaded cards. We move only the cancelled centre's 900 candidates into remaining active capacity (or overflow reserve), reissue their cards at `priority=10`, and invalidate old QR tokens. |
| **20L lookups/hr on result day vs strict consistency on revisions** | IT Cell vs Board Chairman | **CQRS Read Model + Redis Cache + Clock Gate**: Read traffic hits `gateway` + `readmodel_db` + Redis, completely isolated from `scanning-scoring`. Revisions push cache invalidation/updates atomically via outbox events. |

---

## 3. Architecture Diagram

```mermaid
flowchart LR
    UI["React + Vite Web UI"] --> GW["API Gateway & CQRS Read Model (:3000)"]
    GW --> REDIS[("Redis Cache & Rate Limiter")]
    GW --> RMDB[("readmodel_db")]

    GW --> EX["exam-identity (:4001)"]
    GW --> PAY["payment (:4002)"]
    GW --> ALL["allocation (:4003)"]
    GW --> SC["scanning-scoring (:4004)"]
    GW --> NTF["notification (:4005)"]
    GW --> SIM["simulators (:4006)"]

    EX --> EXDB[("exam_db + outbox")]
    PAY --> PAYDB[("payment_db + outbox")]
    ALL --> ALLDB[("allocation_db + outbox")]
    SC --> SCDB[("scanning_scoring_db + outbox")]
    NTF --> NTFDB[("notification_db + outbox")]

    EXDB -.->|OutboxRelay| RMQ[["RabbitMQ Broker (Topic Events + Priority Queues + DLQ)"]]
    PAYDB -.->|OutboxRelay| RMQ
    ALLDB -.->|OutboxRelay| RMQ
    SCDB -.->|OutboxRelay| RMQ

    RMQ --> W1["admit-card-worker (priority 1..10)"]
    RMQ --> W2["scan-ingest-worker"]
    RMQ --> W3["scoring-worker"]
    RMQ --> W4["notification-worker"]

    W1 --> S3[("MinIO / S3 Object Store")]
    W2 --> S3
    SC --> S3
    W4 --> SIM
```

---

## 4. Service & Worker Boundaries

1. **`exam-identity` (`exam_db`)**: Owns users, RBAC JWTs, applicant profiles, centres, shifts, departments, and the injectable system clock. Chosen as a boundary because identity and master exam configuration change infrequently and are consumed read-only by downstream services via events.
2. **`payment` (`payment_db`)**: Owns exam fee and objection fee ledgers, gateway callbacks, and objection refunds. Isolated so financial uniqueness (`UNIQUE(applicant_id, purpose, reference_id)`) and refund invariants never couple to scoring or allocation locks.
3. **`allocation` (`allocation_db`) + `admit-card-worker`**: Owns `centre_shift_inventory`, `allocations`, and `admit_cards`. Separated because seat capacity constraints require strict serializable/row-locked inventory updates, while CPU-heavy PDF+QR generation runs asynchronously in horizontally scalable `admit-card-worker` replicas.
4. **`scanning-scoring` (`scanning_scoring_db`) + `scan-ingest-worker` + `scoring-worker`**: Owns upload sessions, OMR sheet metadata, attendance anomalies, versioned answer keys, objections, raw scores, normalisation runs, and merit history. Isolated so massive batch re-scoring never impacts read traffic.
5. **`notification` (`notification_db`) + `notification-worker`**: Owns candidate notification dedupe state and department webhook delivery logs. Isolated to apply vendor back-pressure (100/s SMS token bucket) and long-lived webhook retries without blocking upstream workflows.
6. **`gateway` (`readmodel_db` + Redis)**: Serves public/candidate APIs, enforces the exact publication minute clock gate, caches results & QR tokens in Redis, and runs independently when scoring/allocation services are offline.

---

## 5. Key Architecture Decision Records (ADRs)

- **ADR-1: RabbitMQ over Kafka/BullMQ-only**: RabbitMQ provides *both* topic-exchange event routing with wildcard version matching (`result.*.v1` / `result.*.v2`) *and* native priority work queues (`x-max-priority: 10`) + dead-letter exchanges (`x-dead-letter-exchange`) + per-consumer `prefetch` back-pressure in a single broker, avoiding running two separate messaging systems.
- **ADR-2: PostgreSQL Transactional Outbox + Idempotent Consumers**: State mutations and `outbox_events` inserts share one ACID transaction; consumers record `(consumer_name, event_id)` in `processed_events` inside their local transaction. State and published events can never disagree even if a process crashes mid-flight.
- **ADR-3: Drizzle ORM + Raw SQL Migrations + Dual PG/PGlite Driver**: Enables strict Postgres constraints (`CHECK`, `UNIQUE`, `FOR UPDATE SKIP LOCKED`) in Docker (`postgres:16-alpine`) while allowing zero-Docker local execution & Vitest property tests via `@electric-sql/pglite` (real Postgres compiled to WASM).
- **ADR-4: Versioned Answer Keys & Normalisation as Data**: Answer keys (`key_version`), normalisation parameters (`norm_version`), and result releases (`revision`) are append-only database entities, enabling instant re-scoring, full candidate score-change explanations, and bit-for-bit merit list rebuilds.

---

## 6. Scenario Coverage Table

All 18 scenarios pass end-to-end via both `npm test` (`tests/scenarios.test.ts`) and `npm run test:scenarios` (`tests/scenario-runner.ts --all --seed=42`):

| # | Scenario | Status | Verification Mechanism |
|---|---|---|---|
| 1 | Payment timeout + duplicate/1h-late callback | **PASS** | Idempotent payment ledger (`UNIQUE(applicant_id, purpose, reference_id)`), status polling reconciliation |
| 2 | Deterministic allocation, capacity & accessibility | **PASS** | Deterministic sort `(applied_at, applicant_id)`, `CHECK` constraints, `fast-check` property tests |
| 3 | Centre cancellation 3 days before exam | **PASS** | Only affected centre moved; unaffected untouched; old QR invalid; notified once |
| 4 | Bulk admit card generation + worker crash recovery | **PASS** | Worker stopped mid-run & restarted; 11/11 valid cards created with 0 gaps & 0 duplicates |
| 5 | Photo update jumps ahead of bulk run | **PASS** | `priority=10` job enqueued; old card QR immediately invalidated |
| 6 | Concurrent admit card status checks during load | **PASS** | Redis status cache + DB fallback serves 30 concurrent checks at 200 OK |
| 7 | Resumable chunked scan upload + duplicate batch | **PASS** | Session tracks `received_chunks`; duplicate batch & SHA-256 sheets deduplicated |
| 8 | 3k unreadable sheets -> review queue; scoring proceeds | **PASS** | Routed to `NEEDS_REVIEW`; healthy sheets score; publication blocked (`409`) until resolved |
| 9 | Paid objections -> upheld refunded once | **PASS** | `key.objection_upheld` outbox event + `UNIQUE(objection_id)` refund constraint |
| 10 | Revised key (3 changed, 1 dropped) + candidate diff | **PASS** | `key_version=2` re-scores sheets, recomputes normalisation, exposes delta explanation |
| 11 | Scoring worker crash halfway through re-scoring | **PASS** | Worker killed & restarted mid-run; `UNIQUE(sheet_id, key_version)` completes cleanly |
| 12 | Exact publication minute + read model survives scoring stop | **PASS** | Injectable clock gates `403 RESULT_NOT_LIVE_YET`; `200 OK` at minute even with scoring stopped |
| 13 | 100/s SMS cap + 2% silent drop fallback to WhatsApp | **PASS** | Redis token bucket + SLA receipt sweeper falls back once to WhatsApp, 0 duplicates |
| 14 | Post-pub normalisation fix + 24h down department | **PASS** | Revision #2 published with reason; down `DEPT-02` catches up on recovery with valid HMAC |
| 15 | Late/out-of-order attendance marks ABSENT | **PASS** | Retroactively flags already-uploaded sheet `ABSENT_ANOMALY` and deletes score |
| 16 | Corrupt sheet image quarantined without blocking | **PASS** | `CORRUPT_QUARANTINED` + `CORRUPT_IMAGE` alert; healthy sheets behind proceed |
| 17 | Event schema v1 & v2 coexist | **PASS** | Gateway consumes both `.v1` and `.v2` concurrently (`schema_version_seen=2`) |
| 18 | Merit list deleted & rebuilt from history | **PASS** | `DELETE FROM merit_list` then replay matches published SHA-256 hash identically |

---

## 7. Known Bugs & Limitations

1. **In-process single-host local mode vs Docker multi-container mode**: When run via `npm run start:local` (zero-Docker mode), services share an in-process `InMemoryBroker` and `PGlite` instances. Multi-container isolation, RabbitMQ persistence across full OS reboot, and MinIO S3 storage are exercised in `docker compose up`.
2. **Scale of demo data vs 9 lakh real scale**: Demo seeding and the scenario runner exercise 10–35 candidates per run so the full 18-scenario suite completes in seconds. The 9-lakh throughput/storage characteristics are validated mathematically and via the scaled load test in `docs/operations.md`.
3. **Synthetic OMR image encoding**: Real physical OMR bubble optical detection (OpenCV skew/thresholding) is replaced by a deterministic PNG pixel-header + visual bubble grid (`pngjs`) so corrupt/unreadable/readable sheet workflows execute on real PNG binaries without C++ native build dependencies.

---

## 8. Where AI Was Used & Verification

- **Usage**: Used AI assistance to scaffold repetitive TypeScript service boilerplate, Drizzle SQL DDL migrations, OpenAPI YAML definitions, and React UI forms.
- **Verification**:
  - Reviewed and adjusted every schema constraint (`CHECK`, `UNIQUE`, `ON CONFLICT`), transaction boundary, and outbox consumer key manually.
  - Caught and fixed real bugs surfaced by running the automated suite: (a) gateway proxy capturing stale upstream URLs across service restarts, (b) `v1`/`v2` consumer idempotency key collision masking schema version upgrades, and (c) vitest parallel WASM DB boot timeouts.
  - Verified invariants via randomized `fast-check` property-based tests and the seeded 18-scenario end-to-end runner.
