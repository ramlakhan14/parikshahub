import { createServiceDb, createBrokerAdapter } from '../packages/shared/src/index.js';
import { ALLOCATION_MIGRATIONS } from '../services/allocation/src/schema.js';
import { startAllocationWorker } from './handlers.js';

async function main() {
  const db = await createServiceDb('allocation');
  await db.migrate(ALLOCATION_MIGRATIONS);
  const broker = createBrokerAdapter();
  const stop = await startAllocationWorker({ db, broker });
  console.log('[allocation-worker] ready and consuming allocation_run');
  process.on('SIGTERM', async () => {
    await stop();
    await broker.close();
    await db.close();
    process.exit(0);
  });
}
void main();
