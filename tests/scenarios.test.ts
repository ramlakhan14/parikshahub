import { describe, it, expect } from 'vitest';
import { runAllScenarios } from './scenario-runner.js';

describe('ParikshaHub End-to-End Scenarios (1-18)', () => {
  it('passes all 18 operational & failure-injection scenarios deterministically', async () => {
    const results = await runAllScenarios({ seed: 42, verbose: true });
    expect(results.length).toBe(18);
    const failed = results.filter((r) => !r.passed);
    if (failed.length > 0) {
      throw new Error('Failed scenarios:\n' + failed.map((f) => `#${f.id} ${f.name}: ${f.detail}`).join('\n'));
    }
  }, 60000);
});
