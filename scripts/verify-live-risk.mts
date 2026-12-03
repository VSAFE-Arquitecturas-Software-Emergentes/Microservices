import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { format } from 'prettier';
import * as ort from 'onnxruntime-node';
import { root } from './lib.mjs';
import { OnnxInference } from '../services/risk-assessment/src/infrastructure/onnx-adapter.ts';
import { DAY_MS, SIX_HOURS_MS } from '../services/risk-assessment/src/domain/live-risk-model.ts';

const url = new URL(process.env.RISK_ASSESSMENT_DATABASE_URL!);
if (
  process.env.DATA_MODE !== 'demo' ||
  url.hostname !== '127.0.0.1' ||
  url.port !== '55436' ||
  url.pathname !== '/risk_assessment_db'
) {
  throw new Error('Replay verification requires the isolated local Risk Assessment database');
}
const through = Math.floor(Date.now() / SIX_HOURS_MS) * SIX_HOURS_MS;
const from = through - 40 * DAY_MS;
const corridors = ['west', 'east', 'held-out'].flatMap((sector, s) =>
  [0, 1, 2].map((ordinal) => {
    const longitude = -77.045 + s * 0.018;
    const latitude = -12.117 + ordinal * 0.006;
    return {
      id: `${sector}-${ordinal}`,
      sector,
      coordinates: [
        [longitude - 0.0007, latitude],
        [longitude + 0.0007, latitude],
      ],
    };
  }),
);
const incidents = [];
for (let day = from; day < through; day += DAY_MS) {
  const published = day + 8 * 3600_000;
  if (published >= through) break;
  for (const route of corridors) {
    for (let n = 0; n < 4; n++) {
      incidents.push({
        id: `${route.id}/${day}/${n}`,
        category: 'OBSTRUCTION',
        location: { lng: route.coordinates[0][0] + n * 0.00015, lat: route.coordinates[0][1] },
        observedAt: new Date(published - 60000).toISOString(),
        publishedAt: new Date(published).toISOString(),
        validUntil: new Date(published + 36 * 3600_000).toISOString(),
      });
    }
  }
}
const sample = {
  source: 'simulation',
  reference: 'Deterministic integration fixture',
  from: new Date(from).toISOString(),
  through: new Date(through).toISOString(),
  heldOutSector: 'held-out',
  corridors,
  incidents,
};
await mkdir(path.join(root, '.local', 'datasets'), { recursive: true });
const fixture = path.join(root, '.local', 'datasets', 'live-risk-fixture.json');
await writeFile(fixture, JSON.stringify(sample));
const { stdout } = await promisify(execFile)(
  process.execPath,
  ['--import', 'tsx', 'scripts/train-live-risk.mts', fixture],
  { cwd: root, env: { ...process.env, VSAFE_STUDY_DATABASE_URL: url.toString() }, timeout: 60000 },
);
const result = JSON.parse(stdout.trim());
assert.equal(result.validated, false);
assert.ok(result.counts.train > result.counts.validation);
assert.ok(result.evaluation.temporal.rocAuc >= 0.6);
assert.ok(result.evaluation.spatial.rocAuc >= 0.6);
const model = path.join(result.directory, 'risk-live.onnx');
const manifest = path.join(result.directory, 'risk-live.json');
const m = JSON.parse(await readFile(manifest, 'utf8'));
assert.equal(m.trainingData, 'simulation');
assert.equal(m.validated, false);
const session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'] });
const active = await session.run({
  features: new ort.Tensor('float32', new Float32Array([0.5, 0, 0, 1, 1]), [1, 5]),
});
assert.ok(Number.isFinite(Number(active.score.data[0])));
await session.release();
process.env.MODEL_PATH = model;
process.env.MODEL_METADATA_PATH = manifest;
const loader = new OnnxInference();
await loader.load();
assert.equal(loader.metadata().validated, false);
const evidence = {
  checkedAt: new Date().toISOString(),
  origin: 'SIMULATION_TEST_FIXTURE',
  studyWindows: result.counts,
  evaluation: result.evaluation,
  onnxExecuted: true,
  rejectedForCurrentRisk: true,
};
await mkdir(path.join(root, 'docs', 'validation'), { recursive: true });
await writeFile(
  path.join(root, 'docs', 'validation', 'live-risk-pipeline.json'),
  await format(JSON.stringify(evidence, null, 2), { parser: 'json', printWidth: 100 }),
);
console.log(JSON.stringify(evidence, null, 2));
