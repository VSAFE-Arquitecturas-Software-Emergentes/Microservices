import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { format } from 'prettier';
import path from 'node:path';
import { root, pause } from './lib.mjs';
import { LocalAssistant } from '../services/risk-assessment/dist/infrastructure/local-assistant.js';
import { OnDemandAssistant } from '../services/risk-assessment/dist/infrastructure/on-demand-assistant.js';

const onDemand = process.argv.includes('--on-demand') ? new OnDemandAssistant(350) : undefined;
const assistant = onDemand || new LocalAssistant();
const initialMemory = process.memoryUsage().rss;
const start = performance.now();
await assistant.load();
const loadMs = Math.round(performance.now() - start);
assert.equal(assistant.status().state, 'READY');
const prompts = [
  ['¿Qué significa el índice de mi recorrido?', 'EXPLAIN'],
  ['¿Con qué datos entrenaron el modelo?', 'LIMITS'],
  ['¿Dónde veo el hash en Sepolia?', 'BLOCKCHAIN'],
];
const results = [];
// Let the prepared ONNX session run once before recording its sustained response times.
await assistant.choose(prompts[0][0]);
for (let i = 0; i < 12; i++) {
  const [question, topic] = prompts[i % prompts.length];
  const start = performance.now();
  const response = await assistant.choose(question);
  assert.equal(response.topic, topic);
  assert.equal(response.mode, 'onnx');
  results.push(Math.round(performance.now() - start));
}
const sorted = [...results].sort((a, b) => a - b);
const startConcurrent = performance.now();
const inFlight = assistant.choose(prompts[0][0]);
const busyFallback = await assistant.choose('BLOCKCHAIN');
assert.equal(busyFallback.mode, 'template');
assert.equal(busyFallback.topic, 'BLOCKCHAIN');
const fallbackMs = Math.round(performance.now() - startConcurrent);
await inFlight;
let idleRelease;
if (onDemand) {
  assert.equal(onDemand.status().inferenceActive, true);
  await pause(700);
  assert.equal(onDemand.status().inferenceActive, false);
  assert.equal(onDemand.status().state, 'READY');
  const wake = performance.now();
  const resumed = await onDemand.choose(prompts[0][0]);
  assert.equal(resumed.mode, 'onnx');
  assert.equal(resumed.topic, prompts[0][1]);
  const wakeAndInferMs = Math.round(performance.now() - wake);
  await pause(700);
  assert.equal(onDemand.status().inferenceActive, false);
  idleRelease = {
    workerExitedOnIdle: true,
    wakeAndInferMs,
    idleRssMiB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}
const evidence = {
  checkedAt: new Date().toISOString(),
  environment: 'local CPU, isolated Node process',
  status: assistant.status(),
  loadMs,
  requests: sorted.length,
  p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
  p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  ...(onDemand
    ? { hostPeakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), idleRelease }
    : { peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }),
  initialRssMiB: Math.round(initialMemory / (1024 * 1024)),
  busyFallbackMs: fallbackMs,
};
await mkdir(path.join(root, 'docs', 'validation'), { recursive: true });
await writeFile(
  path.join(
    root,
    'docs',
    'validation',
    onDemand ? 'assistant-on-demand.json' : 'assistant-performance.json',
  ),
  await format(JSON.stringify(evidence, null, 2), { parser: 'json', printWidth: 100 }),
);
console.log(JSON.stringify(evidence, null, 2));
