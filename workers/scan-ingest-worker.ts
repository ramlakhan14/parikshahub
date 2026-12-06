import { createServiceDb, createBrokerAdapter, createObjectStoreAdapter } from '../packages/shared/src/index.js';
import { SCANNING_SCORING_MIGRATIONS } from '../services/scanning-scoring/src/schema.js';
import { startScanIngestWorker } from './handlers.js';

async function main() {
  const db = await createServiceDb('scanning_scoring');
  await db.migrate(SCANNING_SCORING_MIGRATIONS);
  const broker = createBrokerAdapter();
  const storage = createObjectStoreAdapter();
  const stop = await startScanIngestWorker({ db, broker, storage });
  console.log('[scan-ingest-worker] ready and consuming scan_ingest');
  process.on('SIGTERM', async () => {
    await stop();
    await broker.close();
    await db.close();
    process.exit(0);
  });
}
void main();
