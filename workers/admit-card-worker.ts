import { createServiceDb, createBrokerAdapter, createCacheAdapter, createObjectStoreAdapter } from '../packages/shared/src/index.js';
import { ALLOCATION_MIGRATIONS } from '../services/allocation/src/schema.js';
import { startAdmitCardWorker } from './handlers.js';

async function main() {
  const db = await createServiceDb('allocation');
  await db.migrate(ALLOCATION_MIGRATIONS);
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const storage = createObjectStoreAdapter();
  const stop = await startAdmitCardWorker({ db, broker, cache, storage });
  console.log('[admit-card-worker] ready and consuming admit_card_generate');
  process.on('SIGTERM', async () => {
    await stop();
    await broker.close();
    await cache.close();
    await db.close();
    process.exit(0);
  });
}
void main();
