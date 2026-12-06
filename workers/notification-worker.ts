import { createServiceDb, createBrokerAdapter, createCacheAdapter } from '../packages/shared/src/index.js';
import { NOTIFICATION_MIGRATIONS } from '../services/notification/src/schema.js';
import { startNotificationWorker } from './handlers.js';

async function main() {
  const db = await createServiceDb('notification');
  await db.migrate(NOTIFICATION_MIGRATIONS);
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const stop = await startNotificationWorker({ db, broker, cache });
  console.log('[notification-worker] ready and consuming notify_candidate / notify_department');
  process.on('SIGTERM', async () => {
    await stop();
    await broker.close();
    await cache.close();
    await db.close();
    process.exit(0);
  });
}
void main();
