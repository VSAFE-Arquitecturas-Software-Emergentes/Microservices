import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MunicipalOnnx } from '../services/risk-assessment/src/infrastructure/municipal-onnx';
import { PlanningService } from '../services/route-planning/src/application/planning-service';
import { RiskService } from '../services/risk-assessment/src/application/risk-service';
import { LocalAssistant } from '../services/risk-assessment/src/infrastructure/local-assistant';
import { AssistantSchema } from '@vsafe/contracts';
import { targetFor } from '../services/gateway/src/application/routing';

test('municipal ONNX reproduces held-out scores and abstains outside observed cells', async () => {
  const model = new MunicipalOnnx();
  await model.load();
  const card = model.card() as any;
  assert.equal(card.available, true);
  const meta = JSON.parse(readFileSync('packages/models/municipal-activity.json', 'utf8'));
  assert.ok(meta.evaluation.test.brier < meta.evaluation.test.baselineBrier);
  for (const example of meta.examples)
    assert.ok(Math.abs((await model.predict(example.features)) - example.score) < 1e-6);
  const { origin: a, destination: b } = card.example;
  const covered = await model.assess({
    type: 'LineString',
    coordinates: [
      [a.lng, a.lat],
      [b.lng, b.lat],
    ],
  });
  assert.equal(covered.status, 'AVAILABLE');
  assert.equal(covered.coverage, 1);
  const outside = await model.assess({
    type: 'LineString',
    coordinates: [
      [-77.0303, -12.1211],
      [-77.0369, -12.1267],
    ],
  });
  assert.equal(outside.status, 'OUTSIDE_COVERAGE');
  assert.equal(outside.index, null);
  assert.ok(Date.parse(meta.partitions.trainBefore) < Date.parse(meta.partitions.validationBefore));
});
test('historical context cannot promote an unvalidated current risk estimate', async () => {
  const repo: any = {
    evidence: async () => ({
      samples: 10,
      severe: 2,
      recent: 5,
      coverage: 1,
      syncedAt: Date.now(),
    }),
    saveMetadata: async () => {},
  };
  const inference: any = {
    metadata: () => ({ version: 'synthetic', validated: true, synthetic: true }),
    predict: () => {
      throw Error('must not infer');
    },
  };
  const historical: any = {
    assess: async () => ({ status: 'AVAILABLE', index: 0.7 }),
    card: () => ({}),
  };
  const result = await new RiskService(repo, inference, false, historical).assess([
    {
      id: 'a',
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      },
    },
  ]);
  assert.equal(result.a.level, 'UNKNOWN');
  assert.equal(result.a.score, null);
  assert.equal(result.a.historical?.index, 0.7);
});
test('assistant authorizes the stored route, rejects another session and expires live estimates', async () => {
  let calls = 0;
  const repo: any = {
    option: async (owner: string) =>
      owner === 'owner'
        ? {
            distance: 100,
            duration: 80,
            risk: { level: 'LOW', validUntil: '2000-01-01T00:00:00Z' },
          }
        : null,
  };
  const risk: any = {
    explain: async (context: any) => {
      calls++;
      assert.equal(context.risk.level, 'UNKNOWN');
      return context;
    },
  };
  const service = new PlanningService(repo, {} as any, risk);
  await assert.rejects(
    service.explain('intruder', 'route', 'EXPLAIN', 'es'),
    /ROUTE_OPTION_NOT_FOUND/,
  );
  assert.equal(calls, 0);
  await service.explain('owner', 'route', 'EXPLAIN', 'es');
  assert.equal(calls, 1);
});
test('assistant limits question length and accepts no client-supplied route evidence', () => {
  assert.equal(AssistantSchema.safeParse({ question: 'x'.repeat(301) }).success, false);
  assert.equal(
    AssistantSchema.safeParse({ question: 'EXPLAIN', context: { risk: 'LOW' } }).success,
    false,
  );
  assert.equal(targetFor('/api/v1/routes/model'), 'route-planning');
  assert.equal(targetFor('/api/v1/routes/abc/assistant'), 'route-planning');
  assert.equal(targetFor('/api/v1/routes/abc/download'), null);
});
test('unloaded assistant labels guided answers as fallback and declines free text', async () => {
  const assistant = new LocalAssistant();
  const guided = await assistant.choose('EXPLAIN');
  assert.equal(guided.mode, 'template');
  assert.equal(guided.topic, 'EXPLAIN');
  const free = await assistant.choose('¿Qué significa el índice de mi ruta?');
  assert.equal(free.mode, 'template');
  assert.equal(free.topic, 'OUT_OF_SCOPE');
});
