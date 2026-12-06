import express, { type Express, type Request, type Response } from 'express';
import cors from 'cors';
import {
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ServiceUrls,
  traceMiddleware,
  requireAuth,
  withIdempotentConsumer,
  getSystemTime,
} from '../../../packages/shared/src/index.js';
import { READMODEL_MIGRATIONS } from './schema.js';

export interface GatewayDeps {
  db: DbClient;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  serviceUrls?: ServiceUrls;
}

export async function createGatewayApp(deps: GatewayDeps): Promise<Express> {
  const { db, broker, cache } = deps;
  await db.migrate(READMODEL_MIGRATIONS);

  // Sync Admit Card QR Read Model (survives allocation service downtime!)
  await broker.subscribeEvent<{
    cardId: string;
    cardToken: string;
    applicantId: string;
    revision: number;
    centreId: string;
    shiftId: string;
    seatNumber: number;
    photoVersion: number;
  }>('readmodel-admit-issued', 'admit_card.issued.*', async (evt) => {
    const p = evt.payload;
    await withIdempotentConsumer(db, 'readmodel-admit-issued', evt.eventId, async (tx) => {
      await tx.query(
        `INSERT INTO qr_cards_readmodel (card_token, card_id, applicant_id, revision, centre_id, shift_id, seat_number, photo_version, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'VALID')
         ON CONFLICT (card_token) DO UPDATE SET status = 'VALID', revision = EXCLUDED.revision, updated_at = NOW()`,
        [p.cardToken, p.cardId, p.applicantId, p.revision, p.centreId, p.shiftId, p.seatNumber, p.photoVersion]
      );
    });
    await cache.setJson(`qr:${p.cardToken}`, { valid: true, ...p, status: 'VALID' }, 300);
  });

  await broker.subscribeEvent<{ cardToken: string; reason: string }>(
    'readmodel-admit-invalidated',
    'admit_card.invalidated.*',
    async (evt) => {
      const { cardToken, reason } = evt.payload;
      await withIdempotentConsumer(db, 'readmodel-admit-invalidated', evt.eventId, async (tx) => {
        await tx.query(
          "UPDATE qr_cards_readmodel SET status = 'INVALID', invalidation_reason = $2, updated_at = NOW() WHERE card_token = $1",
          [cardToken, reason]
        );
      });
      await cache.del(`qr:${cardToken}`);
    }
  );

  // Scenario 17: Handle BOTH v1 and v2 result events seamlessly!
  const handleResultEvent = async (evt: {
    eventId: string;
    version: number;
    payload: {
      revision: number;
      keyVersion: number;
      normVersion: number;
      reason: string;
      publishedAtIso: string;
      meritHash: string;
      normalisationParams: unknown;
      results: Array<{
        applicantId: string;
        shiftId: string;
        sheetId: string;
        imageKey: string;
        rawScore: number;
        normalisedScore: number;
        previousRawScore: number | null;
        deltaExplanation: string;
        correctCount: number;
        wrongCount: number;
        rank: number;
        selectedDepartmentId: string | null;
      }>;
    };
  }) => {
    const p = evt.payload;
    await withIdempotentConsumer(db, `readmodel-results-v${evt.version}`, `rev-${p.revision}-v${evt.version}`, async (tx) => {
      await tx.query(
        `INSERT INTO result_revisions_readmodel (revision, key_version, norm_version, reason, published_at, merit_hash, normalisation_params, schema_version_seen)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
         ON CONFLICT (revision) DO UPDATE SET schema_version_seen = GREATEST(result_revisions_readmodel.schema_version_seen, EXCLUDED.schema_version_seen)`,
        [
          p.revision,
          p.keyVersion,
          p.normVersion,
          p.reason,
          p.publishedAtIso,
          p.meritHash,
          JSON.stringify(p.normalisationParams),
          evt.version,
        ]
      );

      for (const r of p.results) {
        await tx.query(
          `INSERT INTO candidate_results_readmodel (
            applicant_id, revision, shift_id, sheet_id, image_key, key_version, norm_version,
            raw_score, normalised_score, previous_raw_score, delta_explanation,
            correct_count, wrong_count, rank, selected_department_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
          ON CONFLICT (applicant_id, revision) DO NOTHING`,
          [
            r.applicantId,
            p.revision,
            r.shiftId,
            r.sheetId,
            r.imageKey,
            p.keyVersion,
            p.normVersion,
            r.rawScore,
            r.normalisedScore,
            r.previousRawScore,
            r.deltaExplanation,
            r.correctCount,
            r.wrongCount,
            r.rank,
            r.selectedDepartmentId,
          ]
        );
      }
    });

    // Warm Redis cache for peak 20 lakh/hr result lookups (Scenario 12!)
    for (const r of p.results) {
      const latestEntry = {
        revision: p.revision,
        publishedAtIso: p.publishedAtIso,
        reason: p.reason,
        keyVersion: p.keyVersion,
        normVersion: p.normVersion,
        ...r,
      };
      await cache.setJson(`result:latest:${r.applicantId}`, latestEntry, 600);
      await cache.del(`result:revisions:${r.applicantId}`);
    }
    await cache.setJson('result:latest_revision_meta', {
      revision: p.revision,
      publishedAtIso: p.publishedAtIso,
      reason: p.reason,
      keyVersion: p.keyVersion,
      normVersion: p.normVersion,
      meritHash: p.meritHash,
    }, 600);
  };

  await broker.subscribeEvent('readmodel-results-v1', 'result.*.v1', handleResultEvent as never);
  await broker.subscribeEvent('readmodel-results-v2', 'result.*.v2', handleResultEvent as never);

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(traceMiddleware('gateway'));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'gateway', broker: broker.getStats() });
  });

  // Read-model QR verification (Scenario 12 & Invariant 8: works even if allocation service is stopped!)
  app.get('/api/read/qr/:cardToken', async (req, res) => {
    const cardToken = String(req.params.cardToken);
    const cached = await cache.getJson(`qr:${cardToken}`);
    if (cached) {
      res.json({ ...cached, source: 'redis-cache', traceId: req.traceId });
      return;
    }
    const row = await db.query<{
      card_id: string;
      applicant_id: string;
      revision: number;
      centre_id: string;
      shift_id: string;
      seat_number: number;
      photo_version: number;
      status: string;
      invalidation_reason: string | null;
    }>('SELECT * FROM qr_cards_readmodel WHERE card_token = $1', [cardToken]);
    if (row.rows.length === 0) {
      res.status(404).json({ valid: false, status: 'UNKNOWN', traceId: req.traceId });
      return;
    }
    const c = row.rows[0];
    const payload = {
      valid: c.status === 'VALID',
      status: c.status,
      cardId: c.card_id,
      applicantId: c.applicant_id,
      revision: c.revision,
      centreId: c.centre_id,
      shiftId: c.shift_id,
      seatNumber: c.seat_number,
      photoVersion: c.photo_version,
      invalidationReason: c.invalidation_reason,
    };
    await cache.setJson(`qr:${cardToken}`, payload, 120);
    res.json({ ...payload, source: 'readmodel-db', traceId: req.traceId });
  });

  // Read-model Result Lookup (Invariant 6 clock gate + Invariant 10 privacy + Scenario 12 survives scoring downtime!)
  app.get('/api/read/results/:applicantId', requireAuth(['APPLICANT', 'BOARD_ADMIN']), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (req.user!.role === 'APPLICANT' && req.user!.applicantId !== applicantId) {
      res.status(403).json({ error: 'Forbidden: cannot view another candidate result', traceId: req.traceId });
      return;
    }

    const now = await getSystemTime(cache);
    const meta = await cache.getJson<{ revision: number; publishedAtIso: string; reason: string }>(
      'result:latest_revision_meta'
    );

    if (meta) {
      if (now.getTime() < new Date(meta.publishedAtIso).getTime()) {
        res.status(403).json({
          error: 'RESULT_NOT_LIVE_YET',
          message: `Results go live at ${meta.publishedAtIso}`,
          currentTimeIso: now.toISOString(),
          publishedAtIso: meta.publishedAtIso,
          traceId: req.traceId,
        });
        return;
      }

      const cached = await cache.getJson(`result:latest:${applicantId}`);
      if (cached) {
        let cachedRevs = await cache.getJson<unknown[]>(`result:revisions:${applicantId}`);
        if (!cachedRevs) {
          const allRevs = await db.query(
            'SELECT cr.*, rr.reason, rr.published_at FROM candidate_results_readmodel cr JOIN result_revisions_readmodel rr ON rr.revision = cr.revision WHERE cr.applicant_id = $1 ORDER BY cr.revision DESC',
            [applicantId]
          );
          cachedRevs = allRevs.rows;
          await cache.setJson(`result:revisions:${applicantId}`, cachedRevs, 600);
        }
        res.json({
          latest: cached,
          revisions: cachedRevs,
          source: 'redis-cache',
          traceId: req.traceId,
        });
        return;
      }
    }

    const revRows = await db.query<{
      revision: number;
      published_at: string;
      reason: string;
    }>('SELECT revision, published_at, reason FROM result_revisions_readmodel ORDER BY revision DESC LIMIT 1');

    if (revRows.rows.length === 0) {
      res.status(404).json({ error: 'Results have not been published yet', traceId: req.traceId });
      return;
    }

    const latestRev = revRows.rows[0];
    if (now.getTime() < new Date(latestRev.published_at).getTime()) {
      res.status(403).json({
        error: 'RESULT_NOT_LIVE_YET',
        message: `Results go live at ${new Date(latestRev.published_at).toISOString()}`,
        currentTimeIso: now.toISOString(),
        publishedAtIso: new Date(latestRev.published_at).toISOString(),
        traceId: req.traceId,
      });
      return;
    }

    const allRevs = await db.query(
      'SELECT cr.*, rr.reason, rr.published_at FROM candidate_results_readmodel cr JOIN result_revisions_readmodel rr ON rr.revision = cr.revision WHERE cr.applicant_id = $1 ORDER BY cr.revision DESC',
      [applicantId]
    );
    if (allRevs.rows.length === 0) {
      res.status(404).json({ error: 'No result record for applicant', traceId: req.traceId });
      return;
    }

    await cache.setJson(`result:latest:${applicantId}`, allRevs.rows[0], 600);
    res.json({
      latest: allRevs.rows[0],
      revisions: allRevs.rows,
      source: 'readmodel-db',
      traceId: req.traceId,
    });
  });

  // Public revision log (visible to everyone after publication!)
  app.get('/api/read/revisions', async (req, res) => {
    const now = await getSystemTime(cache);
    const revs = await db.query<{
      revision: number;
      key_version: number;
      norm_version: number;
      reason: string;
      published_at: string;
      merit_hash: string;
      schema_version_seen: number;
    }>('SELECT revision, key_version, norm_version, reason, published_at, merit_hash, schema_version_seen FROM result_revisions_readmodel ORDER BY revision DESC');
    const visible = revs.rows.filter((r) => now.getTime() >= new Date(r.published_at).getTime());
    res.json({ revisions: visible, currentTimeIso: now.toISOString(), traceId: req.traceId });
  });

  // Invariant 8: Selection verification across revisions (superseded/withdrawn selections show valid=false!)
  app.get('/api/read/selection/verify/:applicantId/:revision', async (req, res) => {
    const applicantId = String(req.params.applicantId);
    const revision = Number(req.params.revision);
    const now = await getSystemTime(cache);

    const latestRes = await db.query<{
      revision: number;
      published_at: string;
      reason: string;
    }>('SELECT revision, published_at, reason FROM result_revisions_readmodel ORDER BY revision DESC LIMIT 1');

    if (latestRes.rows.length === 0 || now.getTime() < new Date(latestRes.rows[0].published_at).getTime()) {
      res.status(403).json({ valid: false, status: 'NOT_LIVE_YET', traceId: req.traceId });
      return;
    }

    const latestRev = latestRes.rows[0];
    const rowRes = await db.query<{
      revision: number;
      selected_department_id: string | null;
      rank: number;
    }>('SELECT revision, selected_department_id, rank FROM candidate_results_readmodel WHERE applicant_id = $1 AND revision = $2', [
      applicantId,
      revision,
    ]);

    if (rowRes.rows.length === 0) {
      res.status(404).json({ valid: false, status: 'UNKNOWN', traceId: req.traceId });
      return;
    }

    const rec = rowRes.rows[0];
    const isCurrentRevision = Number(rec.revision) === Number(latestRev.revision);
    const isSelected = Boolean(rec.selected_department_id);
    const valid = isCurrentRevision && isSelected;
    const status = !isCurrentRevision
      ? 'INVALID_SUPERSEDED'
      : isSelected
        ? 'VALID'
        : 'NOT_SELECTED';

    res.json({
      valid,
      status,
      applicantId,
      checkedRevision: Number(rec.revision),
      latestRevision: Number(latestRev.revision),
      selectedDepartmentId: rec.selected_department_id,
      rank: rec.rank,
      reason: !isCurrentRevision ? `Superseded by revision #${latestRev.revision}: ${latestRev.reason}` : latestRev.reason,
      traceId: req.traceId,
    });
  });

  // Reverse proxy routes when running multi-service Docker architecture
  if (deps.serviceUrls) {
    const proxyTo = (getTargetBase: () => string) => async (req: Request, res: Response) => {
      try {
        const url = `${getTargetBase()}${req.originalUrl}`;
        const headers: Record<string, string> = {
          'x-trace-id': req.traceId,
        };
        if (req.header('authorization')) headers['authorization'] = req.header('authorization')!;
        if (req.header('content-type')) headers['content-type'] = req.header('content-type')!;

        const init: RequestInit = {
          method: req.method,
          headers,
          signal: AbortSignal.timeout(15000),
        };
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          init.body = JSON.stringify(req.body);
        }
        const upstream = await fetch(url, init);
        const contentType = upstream.headers.get('content-type') || 'application/json';
        res.status(upstream.status);
        res.setHeader('content-type', contentType);
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.send(buf);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(503).json({ error: 'Upstream service unavailable', detail: msg, traceId: req.traceId });
      }
    };

    const u = deps.serviceUrls;
    app.use('/api/auth', proxyTo(() => u.examIdentity));
    app.use('/api/applicants', proxyTo(() => u.examIdentity));
    app.use('/api/master', proxyTo(() => u.examIdentity));
    app.use('/api/centres', proxyTo(() => u.examIdentity));
    app.use('/api/system', proxyTo(() => u.examIdentity));
    app.use('/api/internal', proxyTo(() => u.examIdentity));

    app.use('/api/payments', proxyTo(() => u.payment));

    app.use('/api/allocation', proxyTo(() => u.allocation));
    app.use('/api/admit-cards', proxyTo(() => u.allocation));

    app.use('/api/scans', proxyTo(() => u.scanningScoring));
    app.use('/api/attendance', proxyTo(() => u.scanningScoring));
    app.use('/api/keys', proxyTo(() => u.scanningScoring));
    app.use('/api/objections', proxyTo(() => u.scanningScoring));
    app.use('/api/scoring', proxyTo(() => u.scanningScoring));
    app.use('/api/results', proxyTo(() => u.scanningScoring));
    app.use('/api/merit', proxyTo(() => u.scanningScoring));

    app.use('/api/notifications', proxyTo(() => u.notification));
    app.use('/sim', proxyTo(() => u.simulators));
  }

  return app;
}
