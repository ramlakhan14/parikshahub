import { createServiceDb, createObjectStoreAdapter } from '../packages/shared/src/index.js';
import { EXAM_IDENTITY_MIGRATIONS } from '../services/exam-identity/src/schema.js';
import { PAYMENT_MIGRATIONS } from '../services/payment/src/schema.js';
import { ALLOCATION_MIGRATIONS } from '../services/allocation/src/schema.js';
import { SCANNING_SCORING_MIGRATIONS } from '../services/scanning-scoring/src/schema.js';
import { NOTIFICATION_MIGRATIONS } from '../services/notification/src/schema.js';
import { seedDemoData } from './seed.js';

async function main() {
  const [examDb, paymentDb, allocationDb, scoringDb, notificationDb] = await Promise.all([
    createServiceDb('exam_identity'),
    createServiceDb('payment'),
    createServiceDb('allocation'),
    createServiceDb('scanning_scoring'),
    createServiceDb('notification'),
  ]);

  await Promise.all([
    examDb.migrate(EXAM_IDENTITY_MIGRATIONS),
    paymentDb.migrate(PAYMENT_MIGRATIONS),
    allocationDb.migrate(ALLOCATION_MIGRATIONS),
    scoringDb.migrate(SCANNING_SCORING_MIGRATIONS),
    notificationDb.migrate(NOTIFICATION_MIGRATIONS),
  ]);

  const storage = createObjectStoreAdapter();
  await seedDemoData({
    examDb,
    paymentDb,
    allocationDb,
    scoringDb,
    notificationDb,
    storage,
    simulatorsUrl: process.env.SIMULATORS_URL || 'http://simulators:4006',
  });

  console.log('[seeder] Demo data seeded successfully');
  await Promise.all([
    examDb.close(),
    paymentDb.close(),
    allocationDb.close(),
    scoringDb.close(),
    notificationDb.close(),
  ]);
}

void main();
