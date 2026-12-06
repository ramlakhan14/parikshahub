import { startLocalPlatform } from '../scripts/local-dev.js';
import type { AnswerOption } from '../packages/shared/src/index.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runWave(
  url: string,
  headers: Record<string, string>,
  concurrency: number,
  totalRequests: number
) {
  const latencies: number[] = [];
  let errors = 0;
  let nextIdx = 0;
  const startAll = performance.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) break;
      const t0 = performance.now();
      try {
        const res = await fetch(url, { headers });
        if (!res.ok) errors++;
        await res.arrayBuffer();
      } catch {
        errors++;
      }
      latencies.push(performance.now() - t0);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);

  return {
    concurrency,
    totalRequests,
    elapsedSec: Math.round(elapsedSec * 100) / 100,
    rps: Math.round(totalRequests / elapsedSec),
    errors,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

async function main() {
  const baseUrlArg = process.argv.slice(2).find((a) => a.startsWith('--base-url='));
  const externalBaseUrl = baseUrlArg ? baseUrlArg.split('=')[1].replace(/\/$/, '') : null;
  const platform = externalBaseUrl ? null : await startLocalPlatform({ gatewayPort: 0, memoryOnly: true, seed: true });
  const baseUrl = externalBaseUrl || platform!.baseUrl;

  try {
    const login = async (email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'password123' }),
      });
      return ((await r.json()) as { token: string }).token;
    };

    const adminToken = await login('admin@parikshahub.gov.in');
    const hubToken = await login('hub@parikshahub.gov.in');
    const aaravToken = await login('aarav@example.com');

    // Prepare 1 published result so Read Model & Redis cache are warm
    const optsArr: AnswerOption[] = ['A', 'B', 'C', 'D'];
    const answers = Array.from({ length: 150 }, (_, i) => optsArr[i % 4]);
    const genRes = await fetch(`${baseUrl}/sim/hub/generate-sheet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicantId: 'APP-DEMO01', shiftId: 'SHIFT-1', answers }),
    });
    const gen = (await genRes.json()) as { imageBase64: string };
    await fetch(`${baseUrl}/api/scans/upload-sheet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hubToken}` },
      body: JSON.stringify({ hubId: 'HUB-01', shiftId: 'SHIFT-1', applicantId: 'APP-DEMO01', imageBase64: gen.imageBase64 }),
    });
    await new Promise((r) => setTimeout(r, 300));
    await fetch(`${baseUrl}/api/scoring/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ keyVersion: 1 }),
    });
    await new Promise((r) => setTimeout(r, 300));
    await fetch(`${baseUrl}/api/results/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ keyVersion: 1, reason: 'Load test publication' }),
    });
    await new Promise((r) => setTimeout(r, 200));

    if (platform) {
      // Stop scoring service to prove read model independence at load!
      await platform.services.stopScoringService();
    }

    console.log(`\n=== ParikshaHub Scaled-Down Result Lookup Load Test (${platform ? 'Scoring Service STOPPED' : baseUrl}) ===`);
    const waves = [
      { concurrency: 25, total: 500 },
      { concurrency: 100, total: 1000 },
      { concurrency: 250, total: 1500 },
      { concurrency: 500, total: 2000 },
    ];

    for (const w of waves) {
      const stats = await runWave(
        `${baseUrl}/api/read/results/APP-DEMO01`,
        { authorization: `Bearer ${aaravToken}` },
        w.concurrency,
        w.total
      );
      console.log(
        `Concurrency=${String(stats.concurrency).padStart(3)} | Reqs=${stats.totalRequests} | RPS=${stats.rps}/s | p50=${stats.p50Ms}ms | p95=${stats.p95Ms}ms | p99=${stats.p99Ms}ms | errors=${stats.errors}`
      );
    }
    console.log('==================================================================================\n');
  } finally {
    if (platform) await platform.closeAll();
  }
}

void main();
