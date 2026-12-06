import express from 'express';
import { existsSync } from 'fs';
import { join } from 'path';
import { spawn, type ChildProcess } from 'child_process';
import {
  createServiceDb,
  createBrokerAdapter,
  createCacheAdapter,
  createObjectStoreAdapter,
  type DbClient,
  type BrokerAdapter,
  type CacheAdapter,
  type ObjectStoreAdapter,
  type ServiceUrls,
} from '../packages/shared/src/index.js';
import { createExamIdentityApp } from '../services/exam-identity/src/app.js';
import { createPaymentApp } from '../services/payment/src/app.js';
import { createAllocationApp } from '../services/allocation/src/app.js';
import { createScanningScoringApp } from '../services/scanning-scoring/src/app.js';
import { createNotificationApp } from '../services/notification/src/app.js';
import { createSimulatorsApp, createSimulatorState, type SimulatorState } from '../services/simulators/src/app.js';
import { createGatewayApp } from '../services/gateway/src/app.js';
import {
  startAllocationWorker,
  startAdmitCardWorker,
  startScanIngestWorker,
  startScoringWorker,
  startNotificationWorker,
} from '../workers/handlers.js';
import { seedDemoData } from './seed.js';

export interface PlatformHandle {
  gatewayPort: number;
  baseUrl: string;
  broker: BrokerAdapter;
  cache: CacheAdapter;
  storage: ObjectStoreAdapter;
  simulatorState: SimulatorState;
  dbs: {
    exam: DbClient;
    payment: DbClient;
    allocation: DbClient;
    scoring: DbClient;
    notification: DbClient;
    readmodel: DbClient;
  };
  workers: {
    stopAdmitCardWorker: () => Promise<void>;
    restartAdmitCardWorker: () => Promise<void>;
    stopScoringWorker: () => Promise<void>;
    restartScoringWorker: () => Promise<void>;
    stopScanIngestWorker: () => Promise<void>;
    stopNotificationWorker: () => Promise<void>;
  };
  services: {
    stopScoringService: () => Promise<void>;
    restartScoringService: () => Promise<void>;
  };
  closeAll: () => Promise<void>;
}

export async function startLocalPlatform(opts?: {
  gatewayPort?: number;
  memoryOnly?: boolean;
  seed?: boolean;
}): Promise<PlatformHandle> {
  process.env.RUNTIME_MODE = 'local';
  const dbMode = opts?.memoryOnly ? 'memory' : undefined;
  const gatewayPort = opts?.gatewayPort ?? Number(process.env.PORT || 3000);

  const [examDb, paymentDb, allocationDb, scoringDb, notificationDb, readmodelDb] = await Promise.all([
    createServiceDb('exam_identity', dbMode),
    createServiceDb('payment', dbMode),
    createServiceDb('allocation', dbMode),
    createServiceDb('scanning_scoring', dbMode),
    createServiceDb('notification', dbMode),
    createServiceDb('readmodel', dbMode),
  ]);

  const broker = createBrokerAdapter();
  const cache = await createCacheAdapter();
  const storage = createObjectStoreAdapter();
  const simulatorState = createSimulatorState();

  const simulatorsApp = createSimulatorsApp(simulatorState);
  const simulatorsServer = simulatorsApp.listen(0);
  const simAddr = simulatorsServer.address();
  const simPort = typeof simAddr === 'object' && simAddr ? simAddr.port : 4006;
  const simulatorsUrl = `http://127.0.0.1:${simPort}`;
  process.env.SIMULATORS_URL = simulatorsUrl;

  const [examSvc, paymentSvc, allocSvc, notifSvc] = await Promise.all([
    createExamIdentityApp({ db: examDb, broker, cache, storage }),
    createPaymentApp({ db: paymentDb, broker, cache, paymentGatewayUrl: simulatorsUrl }),
    createAllocationApp({
      db: allocationDb,
      broker,
      cache,
      storage,
      verifyBaseUrl: process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${gatewayPort}`,
    }),
    createNotificationApp({ db: notificationDb, broker, cache, simulatorsUrl }),
  ]);

  let scoringSvc = await createScanningScoringApp({ db: scoringDb, broker, cache, storage });

  const examServer = examSvc.app.listen(0);
  const paymentServer = paymentSvc.app.listen(0);
  const allocServer = allocSvc.app.listen(0);
  let scoringServer = scoringSvc.app.listen(0);
  const notifServer = notifSvc.app.listen(0);

  const portOf = (srv: ReturnType<typeof examSvc.app.listen>) => {
    const addr = srv.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  };

  process.env.PAYMENT_SELF_URL = `http://127.0.0.1:${portOf(paymentServer)}`;
  process.env.NOTIFICATION_SELF_URL = `http://127.0.0.1:${portOf(notifServer)}`;

  const serviceUrls: ServiceUrls = {
    examIdentity: `http://127.0.0.1:${portOf(examServer)}`,
    payment: `http://127.0.0.1:${portOf(paymentServer)}`,
    allocation: `http://127.0.0.1:${portOf(allocServer)}`,
    scanningScoring: `http://127.0.0.1:${portOf(scoringServer)}`,
    notification: `http://127.0.0.1:${portOf(notifServer)}`,
    simulators: simulatorsUrl,
    gateway: `http://127.0.0.1:${gatewayPort}`,
  };

  examSvc.outboxRelay.start();
  paymentSvc.outboxRelay.start();
  allocSvc.outboxRelay.start();
  scoringSvc.outboxRelay.start();
  notifSvc.outboxRelay.start();

  // Start workers
  const stopAlloc = await startAllocationWorker({ db: allocationDb, broker });
  let stopAdmit = await startAdmitCardWorker({
    db: allocationDb,
    broker,
    cache,
    storage,
    verifyBaseUrl: serviceUrls.gateway,
  });
  const stopScan = await startScanIngestWorker({ db: scoringDb, broker, storage });
  let stopScoring = await startScoringWorker({ db: scoringDb, broker });
  const stopNotif = await startNotificationWorker({ db: notificationDb, broker, cache, simulatorsUrl });

  // Seed demo data
  if (opts?.seed !== false) {
    await seedDemoData({
      baseUrl: serviceUrls.gateway,
      examDb,
      paymentDb,
      allocationDb,
      scoringDb,
      notificationDb,
      storage,
      simulatorsUrl,
    });
  }

  const gatewayApp = await createGatewayApp({ db: readmodelDb, broker, cache, serviceUrls });

  // Serve built frontend static files if available (production / single-container mode)
  const frontendDist = join(process.cwd(), 'frontend', 'dist');
  if (existsSync(frontendDist)) {
    gatewayApp.use(express.static(frontendDist));
    gatewayApp.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/sim') || req.path === '/health') {
        next();
        return;
      }
      res.sendFile(join(frontendDist, 'index.html'));
    });
  } else {
    console.warn(`[gateway] frontend/dist not found at ${frontendDist}; serving API-only mode`);
  }

  const gatewayServer = gatewayApp.listen(gatewayPort);
  const actualGatewayPort = portOf(gatewayServer);

  return {
    gatewayPort: actualGatewayPort,
    baseUrl: `http://127.0.0.1:${actualGatewayPort}`,
    broker,
    cache,
    storage,
    simulatorState,
    dbs: {
      exam: examDb,
      payment: paymentDb,
      allocation: allocationDb,
      scoring: scoringDb,
      notification: notificationDb,
      readmodel: readmodelDb,
    },
    workers: {
      stopAdmitCardWorker: async () => stopAdmit(),
      restartAdmitCardWorker: async () => {
        stopAdmit = await startAdmitCardWorker({
          db: allocationDb,
          broker,
          cache,
          storage,
          verifyBaseUrl: `http://127.0.0.1:${actualGatewayPort}`,
        });
      },
      stopScoringWorker: async () => stopScoring(),
      restartScoringWorker: async () => {
        stopScoring = await startScoringWorker({ db: scoringDb, broker });
      },
      stopScanIngestWorker: async () => stopScan(),
      stopNotificationWorker: async () => stopNotif(),
    },
    services: {
      stopScoringService: async () => {
        scoringSvc.outboxRelay.stop();
        await new Promise<void>((r) => scoringServer.close(() => r()));
      },
      restartScoringService: async () => {
        scoringSvc = await createScanningScoringApp({ db: scoringDb, broker, cache, storage });
        scoringServer = scoringSvc.app.listen(0);
        serviceUrls.scanningScoring = `http://127.0.0.1:${portOf(scoringServer)}`;
        scoringSvc.outboxRelay.start();
      },
    },
    closeAll: async () => {
      examSvc.outboxRelay.stop();
      paymentSvc.outboxRelay.stop();
      allocSvc.outboxRelay.stop();
      scoringSvc.outboxRelay.stop();
      notifSvc.outboxRelay.stop();
      await stopAlloc();
      await stopAdmit();
      await stopScan();
      await stopScoring();
      await stopNotif();
      await broker.close();
      await cache.close();
      await Promise.all([
        new Promise<void>((r) => gatewayServer.close(() => r())),
        new Promise<void>((r) => examServer.close(() => r())),
        new Promise<void>((r) => paymentServer.close(() => r())),
        new Promise<void>((r) => allocServer.close(() => r())),
        new Promise<void>((r) => scoringServer.close(() => r())),
        new Promise<void>((r) => notifServer.close(() => r())),
        new Promise<void>((r) => simulatorsServer.close(() => r())),
      ]);
      await Promise.all([
        examDb.close(),
        paymentDb.close(),
        allocationDb.close(),
        scoringDb.close(),
        notificationDb.close(),
        readmodelDb.close(),
      ]);
    },
  };
}

// Run when invoked directly via `npm run start:local`, `tsx scripts/local-dev.ts`, or `node dist/scripts/local-dev.js`
const argv1 = (process.argv[1] || '').replace(/\\/g, '/');
const isDirect = argv1.endsWith('scripts/local-dev.ts') || argv1.endsWith('scripts/local-dev.js');
if (isDirect) {
  (async () => {
    const platform = await startLocalPlatform({ gatewayPort: Number(process.env.PORT || 3000), seed: true });
    console.log(`\n==================================================`);
    console.log(` ParikshaHub API Gateway & Read Model: ${platform.baseUrl}`);
    console.log(` Demo Logins:`);
    console.log(`   Board Admin    : admin@parikshahub.gov.in / password123`);
    console.log(`   Subject Expert : expert@parikshahub.gov.in / password123`);
    console.log(`   Hub Operator   : hub@parikshahub.gov.in / password123`);
    console.log(`   Department     : dept@parikshahub.gov.in / password123`);
    console.log(`   Applicant      : aarav@example.com / password123`);
    console.log(`==================================================\n`);

    let viteProc: ChildProcess | null = null;
    if (
      process.env.NO_VITE !== '1' &&
      process.env.NODE_ENV !== 'production' &&
      existsSync(join(process.cwd(), 'frontend', 'package.json'))
    ) {
      viteProc = spawn('npm', ['--prefix', 'frontend', 'run', 'dev', '--', '--host', '0.0.0.0'], {
        stdio: 'inherit',
        shell: true,
        env: { ...process.env, VITE_API_URL: platform.baseUrl },
      });
    }

    const shutdown = async () => {
      if (viteProc) viteProc.kill();
      await platform.closeAll();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })();
}
