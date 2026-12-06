import { createServiceDb, createBrokerAdapter, createCacheAdapter, createObjectStoreAdapter } from '../../../packages/shared/src/index.js';
import { createExamIdentityApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 4001);
  const db = await createServiceDb('exam_identity');
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const storage = createObjectStoreAdapter();
  const { app, outboxRelay } = await createExamIdentityApp({ db, broker, cache, storage });
  outboxRelay.start();
  const server = app.listen(port, () => console.log(`[exam-identity] listening on :${port}`));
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
