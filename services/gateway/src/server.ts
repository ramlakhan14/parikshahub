import { createServiceDb, createBrokerAdapter, createCacheAdapter } from '../../../packages/shared/src/index.js';
import { createGatewayApp } from './app.js';

async function main() {
  const port = Number(process.env.PORT || 3000);
  const db = await createServiceDb('readmodel');
  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const app = await createGatewayApp({
    db,
    broker,
    cache,
    serviceUrls: {
      examIdentity: process.env.EXAM_IDENTITY_URL || 'http://exam-identity:4001',
      payment: process.env.PAYMENT_URL || 'http://payment:4002',
      allocation: process.env.ALLOCATION_URL || 'http://allocation:4003',
      scanningScoring: process.env.SCANNING_SCORING_URL || 'http://scanning-scoring:4004',
      notification: process.env.NOTIFICATION_URL || 'http://notification:4005',
      simulators: process.env.SIMULATORS_URL || 'http://simulators:4006',
      gateway: process.env.PUBLIC_API_URL || 'http://localhost:3000',
    },
  });
  app.listen(port, () => console.log(`[gateway] listening on :${port}`));
}
void main();
