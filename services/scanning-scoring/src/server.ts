import { createServiceDb, createBrokerAdapter, createCacheAdapter, createObjectStoreAdapter } from '../../../packages/shared/src/index.js';
import { createScanningScoringApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 4004);
  const db = await createServiceDb('scanning_scoring');
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const storage = createObjectStoreAdapter();
  const { app, outboxRelay } = await createScanningScoringApp({ db, broker, cache, storage });
  outboxRelay.start();
  const server = app.listen(port, () => console.log(`[scanning-scoring] listening on :${port}`));
  process.on('SIGTERM', async () => {
    outboxRelay.stop();
    server.close();
    await broker.close();
    await cache.close();
    await db.close();
    process.exit(0);
  });
}
void main();
