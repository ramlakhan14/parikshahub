import { createServiceDb, createBrokerAdapter } from '../packages/shared/src/index.js';
import { SCANNING_SCORING_MIGRATIONS } from '../services/scanning-scoring/src/schema.js';
import { startScoringWorker } from './handlers.js';

async function main() {
  const db = await createServiceDb('scanning_scoring');
  await db.migrate(SCANNING_SCORING_MIGRATIONS);
  const broker = createBrokerAdapter();
  const stop = await startScoringWorker({ db, broker });
  console.log('[scoring-worker] ready and consuming score_sheet');
  process.on('SIGTERM', async () => {
    await stop();
    await broker.close();
    await db.close();
    process.exit(0);
  });
}
void main();
