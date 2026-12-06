import { createServiceDb, createBrokerAdapter, createCacheAdapter } from '../../../packages/shared/src/index.js';
import { createNotificationApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 4005);
  const db = await createServiceDb('notification');
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const { app, outboxRelay } = await createNotificationApp({ db, broker, cache });
  outboxRelay.start();
  const server = app.listen(port, () => console.log(`[notification] listening on :${port}`));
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
