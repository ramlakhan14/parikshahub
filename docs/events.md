# ParikshaHub Event & Queue Catalogue

## 1. Transport, Outbox & Idempotency Rules
- **Broker**: RabbitMQ (`parikshahub.events` topic exchange + `parikshahub.dlx` dead-letter exchange) in Docker/production; `InMemoryBroker` implementing identical semantics for local zero-Docker execution & tests.
- **Transactional Outbox**: Every domain service writes state changes and `outbox_events` rows inside the **same PostgreSQL transaction**. An `OutboxRelay` publishes pending rows (`FOR UPDATE SKIP LOCKED`) and sets `published_at`.
- **Consumer Idempotency**: Every consumer records `(consumer_name, event_id)` inside `processed_events` in the same DB transaction as its projection update (`withIdempotentConsumer`), making duplicate deliveries harmless.
- **Retry & Dead-Letter Queues**: Work queues retry with exponential backoff (`200ms * 2^(attempt-1)`, capped at `3000ms`), up to `maxAttempts` (`4` for general workers, `8` for department webhooks), then route to `<queue>.dlq`.

---

## 2. Domain Events (`parikshahub.events`)

| Event Type | Version | Routing Key | Producer | Consumers | Key Payload Fields |
|---|---|---|---|---|---|
| `applicant.registered` | v1 | `applicant.registered.v1` | `exam-identity` | `allocation`, `scanning-scoring`, `notification` | `applicantId, fullName, dob, phone, email, prefDistrict1..3, requiresGroundFloor, requiresScribe, feeWaiverEligible, photoKey, photoVersion, appliedAt` |
| `applicant.photo_updated` | v1 | `applicant.photo_updated.v1` | `exam-identity` | `allocation` | `applicantId, photoKey, photoVersion, priority=10` |
| `centre.upserted` | v1 | `centre.upserted.v1` | `exam-identity` | `allocation` | `id, code, name, districtId, districtName, totalSeats, groundFloorSeats, status` |
| `centre.cancelled` | v1 | `centre.cancelled.v1` | `exam-identity` | `allocation` | `centreId, reason` |
| `payment.fee_paid` | v1 | `payment.fee_paid.v1` | `payment` | `allocation` | `paymentId, applicantId, amountInr, status, gatewayTxnId` |
| `payment.objection_paid` | v1 | `payment.objection_paid.v1` | `payment` | *(audit)* | `paymentId, applicantId, objectionId, questionNo, amountInr` |
| `payment.refund_issued` | v1 | `payment.refund_issued.v1` | `payment` | *(audit)* | `refundId, paymentId, applicantId, objectionId, amountInr, gatewayRefundId` |
| `allocation.seat_assigned` | v1 | `allocation.seat_assigned.v1` | `allocation` | *(audit)* | `runId, applicantId, centreId, shiftId, seatNumber, groundFloor, scribeAllowed` |
| `allocation.seat_reassigned` | v1 | `allocation.seat_reassigned.v1` | `allocation` | `notification` | `runId, applicantId, centreId, shiftId, seatNumber` |
| `admit_card.issued` | v1 | `admit_card.issued.v1` | `allocation` | `gateway` (read model) | `cardId, cardToken, applicantId, revision, centreId, shiftId, seatNumber, photoVersion, pdfKey` |
| `admit_card.invalidated` | v1 | `admit_card.invalidated.v1` | `allocation` | `gateway` (read model) | `cardId, cardToken, applicantId, reason` |
| `scan.ingested` | v1 | `scan.ingested.v1` | `scanning-scoring` | *(audit)* | `sheetId, applicantId, shiftId, imageKey` |
| `scan.corrupt_detected` | v1 | `scan.corrupt_detected.v1` | `scanning-scoring` | *(alert log)* | `sheetId, hubId, applicantId, reason` |
| `key.objection_upheld` | v1 | `key.objection_upheld.v1` | `scanning-scoring` | `payment` | `objectionId, applicantId, paymentId, questionNo` |
| `result.published` | v1 / v2 | `result.published.v1`, `.v2` | `scanning-scoring` | `gateway`, `notification` | `revision, keyVersion, normVersion, reason, publishedAtIso, meritHash, normalisationParams, results[]` (+ `schemaVersion, auditSummary` in v2) |
| `result.revised` | v1 / v2 | `result.revised.v1`, `.v2` | `scanning-scoring` | `gateway`, `notification` | Same as `result.published` with `revision >= 2` |

### Event Schema Evolution (Scenario 17)
- `scanning-scoring` dual-publishes `v1` and `v2` envelopes on `result.published` / `result.revised`.
- `notification` subscribes to `result.*.v1`; `gateway` subscribes to both `result.*.v1` and `result.*.v2`, deduplicating by `rev-${revision}` in `processed_events` and recording `schema_version_seen`. Legacy `v1` consumers and new `v2` consumers run simultaneously with zero downtime.

---

## 3. Work Queues (`x-max-priority: 10`)

| Queue | Priority Levels | Worker | Prefetch | Retry / DLQ Policy |
|---|---|---|---|---|
| `allocation_run` | `5` | `allocation-worker` | 1 | 4 attempts -> `allocation_run.dlq`; deterministic `(applied_at, applicant_id)` |
| `admit_card_generate` | `1` (bulk), `10` (photo update / centre cancel) | `admit-card-worker` | 4 | 4 attempts, exp backoff -> `admit_card_generate.dlq` |
| `scan_ingest` | `2` | `scan-ingest-worker` | 6 | 4 attempts -> `scan_ingest.dlq`; corrupt sheets quarantined cleanly |
| `score_sheet` | `3` | `scoring-worker` | 8 | 4 attempts -> `score_sheet.dlq`; DB `UNIQUE(sheet_id, key_version)` makes crash recovery idempotent |
| `notify_candidate` | `4` (results), `5` (WA fallback), `8` (centre cancel) | `notification-worker` | 10 | Token-bucket rate limit `100/s` triggers backpressure retry; silent drops swept to WhatsApp |
| `notify_department` | `9` | `notification-worker` | 4 | 8 attempts, exp backoff -> `notify_department.dlq`; manual/cron retry when endpoint recovers |

---

## 4. Department Webhook Signature Verification
Every webhook POST sent to a recruiting department includes:
- `X-ParikshaHub-Signature`: Lowercase hex `HMAC-SHA256(rawRequestBody, departmentWebhookSecret)`
- `X-ParikshaHub-Revision`: Integer revision number (`1`, `2`, ...)
- `X-ParikshaHub-Event-Id`: Unique outbox event ID

**Verification pseudocode (Department server):**
```ts
const expected = crypto
  .createHmac('sha256', DEPARTMENT_WEBHOOK_SECRET)
  .update(rawBodyString)
  .digest('hex');
const valid = crypto.timingSafeEqual(
  Buffer.from(expected, 'utf8'),
  Buffer.from(req.headers['x-parikshahub-signature'], 'utf8')
);
```
Departments must reject requests with `valid === false` (HTTP 401) and store `revision` idempotently so duplicate deliveries never overwrite newer revisions.
