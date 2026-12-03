import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { format } from 'prettier';
import path from 'node:path';
import { root } from './lib.mjs';
import { LocalAssistant } from '../services/risk-assessment/dist/infrastructure/local-assistant.js';

const assistant = new LocalAssistant();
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
const evidence = {
  checkedAt: new Date().toISOString(),
  environment: 'local CPU, isolated Node process',
  status: assistant.status(),
  loadMs,
  requests: sorted.length,
  p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
  p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  initialRssMiB: Math.round(initialMemory / (1024 * 1024)),
  busyFallbackMs: fallbackMs,
};
await mkdir(path.join(root, 'docs', 'validation'), { recursive: true });
await writeFile(
  path.join(root, 'docs', 'validation', 'assistant-performance.json'),
  await format(JSON.stringify(evidence, null, 2), { parser: 'json', printWidth: 100 }),
);
console.log(JSON.stringify(evidence, null, 2));
