import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Geometry } from '@vsafe/contracts';
import {
  LiveRiskReleaseSchema,
  liveModelCause,
  routeCells,
  DAY_MS,
  LIVE_RISK_TARGET,
} from '../services/risk-assessment/src/domain/live-risk-model';
import {
  RiskService,
  type EvidenceRepository,
} from '../services/risk-assessment/src/application/risk-service';

const geometry: Geometry = {
  type: 'LineString',
  coordinates: [
    [-77.044, -12.111],
    [-77.042, -12.111],
  ],
};
const outside: Geometry = {
  type: 'LineString',
  coordinates: [
    [-77.044, -12.111],
    [-77.025, -12.12],
    [-77.042, -12.111],
  ],
};
const now = Date.UTC(2026, 11, 3);
const iso = (day: number) => new Date(now + day * DAY_MS).toISOString();
const metric = {
  rows: 60,
  positiveRows: 22,
  negativeRows: 38,
  rocAuc: 0.71,
  brier: 0.18,
  baselineBrier: 0.24,
};
const manifest = {
  version: 'live-0123456789ab',
  sha256: 'a'.repeat(64),
  datasetSha256: 'b'.repeat(64),
  featureSchema: 'vsafe-risk-v1',
  trainingData: 'observed-vsafe-published-reports',
  validated: true,
  target: LIVE_RISK_TARGET,
  validUntil: iso(29),
  thresholds: [0.15, 0.48],
  coverageCells: [...routeCells(geometry)!],
  study: {
    reference: 'Schema fixture',
    heldOutSector: 'external-sector',
    from: iso(-36),
    trainUntil: iso(-15),
    validationUntil: iso(-8),
    observedThrough: iso(-1),
  },
  evaluation: { validation: metric, temporal: metric, spatial: metric },
};

test('live releases require real provenance and both temporal and spatial evaluation', () => {
  assert.ok(LiveRiskReleaseSchema.safeParse(manifest).success);
  assert.equal(
    LiveRiskReleaseSchema.safeParse({ ...manifest, trainingData: 'simulation' }).success,
    false,
  );
  assert.equal(
    LiveRiskReleaseSchema.safeParse({ ...manifest, validUntil: iso(60) }).success,
    false,
  );
  assert.equal(
    LiveRiskReleaseSchema.safeParse({
      ...manifest,
      evaluation: { ...manifest.evaluation, spatial: { ...metric, brier: 0.26 } },
    }).success,
    false,
  );
});

test('current scores expire and a polyline cannot leave the evaluated cells', () => {
  const release = LiveRiskReleaseSchema.parse(manifest);
  const covered = new Set(release.coverageCells);
  assert.equal(liveModelCause(release, covered, geometry, now), null);
  assert.equal(liveModelCause(release, covered, outside, now), 'OUTSIDE_LIVE_MODEL_SCOPE');
  assert.equal(
    liveModelCause(release, covered, geometry, Date.parse(release.validUntil)),
    'LIVE_MODEL_EXPIRED',
  );
});

test('demo and out-of-scope geometries cannot use a current release', async () => {
  const day = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const date = (offset: number) => new Date(day + offset * DAY_MS).toISOString();
  const live = LiveRiskReleaseSchema.parse({
    ...manifest,
    validUntil: date(29),
    study: {
      ...manifest.study,
      from: date(-36),
      trainUntil: date(-15),
      validationUntil: date(-8),
      observedThrough: date(-1),
    },
  });
  const repo = {
    evidence: async () => ({ samples: 8, severe: 2, recent: 1, coverage: 1, syncedAt: Date.now() }),
    saveMetadata: async () => {},
  } as EvidenceRepository;
  let calls = 0;
  const model = {
    metadata: () => ({ version: live.version, validated: true, synthetic: false, live }),
    predict: async () => {
      calls++;
      return 0.5;
    },
  };
  const result = await new RiskService(repo, model).assess([
    { id: 'covered', geometry },
    { id: 'outside', geometry: outside },
  ]);
  assert.equal(result.covered.level, 'HIGH');
  assert.equal(result.outside.cause, 'OUTSIDE_LIVE_MODEL_SCOPE');
  const demo = await new RiskService(repo, model, true).assess([{ id: 'demo', geometry }]);
  assert.equal(demo.demo.cause, 'MODEL_NOT_VALIDATED');
  assert.equal(calls, 1);
});
