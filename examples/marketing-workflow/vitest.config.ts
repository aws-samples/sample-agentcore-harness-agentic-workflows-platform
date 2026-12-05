import { defineConfig } from 'vitest/config';

// CDK synth tests stage Lambda assets (provider framework, log retention),
// which can exceed vitest's 5s default on cold caches. Synthesis is
// CPU-bound: the cold first synth (aws-cdk-lib load plus first asset
// fingerprinting) takes ~2.5s on an idle host but exceeded 30s at host
// load 25-108, so this file allows 120s per test.
export default defineConfig({
  test: { testTimeout: 120_000 },
});
