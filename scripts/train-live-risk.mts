import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { root } from './lib.mjs';
import { RiskPolicy } from '../services/risk-assessment/src/domain/risk-policy.ts';
import {
  DAY_MS,
  SIX_HOURS_MS,
  MODEL_MAX_AGE_MS,
  LIVE_RISK_TARGET,
  LiveRiskReleaseSchema,
  acceptRiskMetrics,
  routeCells,
} from '../services/risk-assessment/src/domain/live-risk-model.ts';
import { evidenceQuery } from '../services/risk-assessment/src/infrastructure/evidence-query.ts';
import type { Geometry } from '@vsafe/contracts';

const require = createRequire(import.meta.url);
const { onnx } = require('onnx-proto');
const lng = z.number().min(-77.4).max(-76.5);
const lat = z.number().min(-12.5).max(-11.5);
const time = z.iso.datetime();
const schema = z
  .object({
    source: z.enum(['observed-vsafe-published-reports', 'simulation']),
    reference: z.string().min(3).max(120),
    from: time,
    through: time,
    heldOutSector: z.string().min(1).max(60),
    corridors: z
      .array(
        z
          .object({
            id: z.string().min(1).max(60),
            sector: z.string().min(1).max(60),
            coordinates: z
              .array(z.tuple([lng, lat]))
              .min(2)
              .max(500),
          })
          .strict(),
      )
      .min(3)
      .max(40),
    incidents: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            category: z.enum(['THEFT', 'ASSAULT', 'HARASSMENT', 'OBSTRUCTION']),
            location: z.object({ lat, lng }).strict(),
            observedAt: time,
            publishedAt: time,
            validUntil: time,
          })
          .strict(),
      )
      .min(1)
      .max(150_000),
  })
  .strict();

type Example = { x: number[]; y: number };
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const sigmoid = (x: number) => 1 / (1 + Math.exp(-Math.max(-35, Math.min(35, x))));

function fit(samples: Example[]) {
  const w = Array(5).fill(0) as number[];
  let bias = 0;
  const predict = (x: number[]) => sigmoid(x.reduce((sum, v, i) => sum + v * w[i], bias));
  for (let step = 0; step < 1200; step++) {
    const gradient = w.map(() => 0);
    let interceptGradient = 0;
    for (const { x, y } of samples) {
      const error = predict(x) - y;
      interceptGradient += error;
      for (let i = 0; i < w.length; i++) gradient[i] += error * x[i];
    }
    bias -= (0.5 * interceptGradient) / samples.length;
    for (let i = 0; i < w.length; i++) {
      w[i] -= 0.5 * (gradient[i] / samples.length + 0.0001 * w[i]);
    }
  }
  return { w, bias, predict };
}

function evaluate(samples: Example[], predict: (x: number[]) => number, baseline: number) {
  const scores = samples
    .map(({ x, y }) => ({ score: predict(x), y }))
    .sort((a, b) => a.score - b.score);
  const rows = scores.length;
  const positiveRows = scores.reduce((sum, s) => sum + s.y, 0);
  const negativeRows = rows - positiveRows;
  let rankSum = 0;
  for (let i = 0; i < rows;) {
    let end = i + 1;
    while (end < rows && scores[end].score === scores[i].score) end++;
    for (let k = i; k < end; k++) rankSum += (scores[k].y * (i + 1 + end)) / 2;
    i = end;
  }
  return {
    rows,
    positiveRows,
    negativeRows,
    brier: scores.reduce((sum, s) => sum + (s.score - s.y) ** 2, 0) / rows,
    baselineBrier: scores.reduce((sum, s) => sum + (baseline - s.y) ** 2, 0) / rows,
    rocAuc:
      positiveRows && negativeRows
        ? (rankSum - (positiveRows * (positiveRows + 1)) / 2) / (positiveRows * negativeRows)
        : 0,
  };
}

function exportOnnx(w: number[], bias: number): Uint8Array {
  const value = (name: string, size: number) => ({
    name,
    type: { tensorType: { elemType: 1, shape: { dim: [{ dimValue: 1 }, { dimValue: size }] } } },
  });
  return onnx.ModelProto.encode(
    onnx.ModelProto.create({
      irVersion: 8,
      opsetImport: [{ domain: '', version: 13 }],
      producerName: 'VSafe live route study',
      graph: {
        name: LIVE_RISK_TARGET,
        input: [value('features', 5)],
        output: [value('score', 1)],
        initializer: [
          { name: 'weights', dims: [5, 1], dataType: 1, floatData: w },
          { name: 'bias', dims: [1], dataType: 1, floatData: [bias] },
        ],
        node: [
          { opType: 'MatMul', input: ['features', 'weights'], output: ['linear'] },
          { opType: 'Add', input: ['linear', 'bias'], output: ['logit'] },
          { opType: 'Sigmoid', input: ['logit'], output: ['score'] },
        ],
      },
    }),
  ).finish();
}

if (!process.argv[2]) throw new Error('Usage: npm run model:train:live -- <study.json>');
const bytes = await readFile(path.resolve(process.argv[2]));
if (bytes.length > 80 * 1024 * 1024) throw new Error('STUDY_TOO_LARGE');
const input = schema.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
const periodStart = Date.parse(input.from);
const from = Math.ceil((periodStart + DAY_MS) / SIX_HOURS_MS) * SIX_HOURS_MS;
const through = Math.floor(Date.parse(input.through) / SIX_HOURS_MS) * SIX_HOURS_MS;
if (
  Date.parse(input.through) > Date.now() ||
  through - from < 35 * DAY_MS ||
  through - from > 120 * DAY_MS
) {
  throw new Error('STUDY_REQUIRES_35_TO_120_COMPLETE_DAYS_AFTER_WARMUP');
}
const validationUntil = through - 7 * DAY_MS;
const trainUntil = validationUntil - 7 * DAY_MS;
const corridors = input.corridors.map((c) => {
  const geometry: Geometry = { type: 'LineString', coordinates: c.coordinates };
  const cells = routeCells(geometry);
  if (!cells) throw new Error('INVALID_CORRIDOR_GEOMETRY');
  return { ...c, geometry, cells, heldOut: c.sector === input.heldOutSector };
});
const uniqueCorridors = new Set(corridors.map((c) => c.id));
const groups = new Set(corridors.map((c) => c.sector));
if (
  uniqueCorridors.size !== corridors.length ||
  groups.size < 3 ||
  !groups.has(input.heldOutSector)
) {
  throw new Error('STUDY_REQUIRES_DISTINCT_CORRIDORS_AND_THREE_SECTORS');
}
const fittedCells = new Set(corridors.filter((c) => !c.heldOut).flatMap((c) => [...c.cells]));
if (corridors.some((c) => c.heldOut && [...c.cells].some((id) => fittedCells.has(id)))) {
  throw new Error('SPATIAL_HOLDOUT_OVERLAPS_TRAINING_CELLS');
}
const uniqueIncidents = new Set<string>();
for (const i of input.incidents) {
  const publishedAt = Date.parse(i.publishedAt);
  if (
    uniqueIncidents.has(i.id) ||
    Date.parse(i.observedAt) > publishedAt ||
    publishedAt < periodStart ||
    publishedAt > Date.parse(input.through) ||
    Date.parse(i.validUntil) <= publishedAt
  ) {
    throw new Error('INVALID_STUDY_PUBLICATION_OR_DUPLICATE');
  }
  uniqueIncidents.add(i.id);
}
const url = process.env.VSAFE_STUDY_DATABASE_URL;
if (!url) throw new Error('Set VSAFE_STUDY_DATABASE_URL to a local PostgreSQL with PostGIS');
const target = new URL(url);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
  throw new Error('STUDY_DATABASE_MUST_BE_LOCAL');
}
const sql = new pg.Client({ connectionString: url });
const train: Example[] = [],
  validation: Example[] = [],
  temporal: Example[] = [],
  spatial: Example[] = [];
const coverage = new Set<string>();
await sql.connect();
try {
  await sql.query('BEGIN');
  await sql.query("SET LOCAL statement_timeout='8s'");
  const spatialCheck = await sql.query(
    `
    WITH corridors AS (
      SELECT sector,ST_GeomFromGeoJSON(geometry)::geography AS shape
      FROM jsonb_to_recordset($1) AS c(sector text,geometry jsonb)
    )
    SELECT EXISTS (SELECT 1 FROM corridors a,corridors b
      WHERE a.sector=$2 AND b.sector<>$2 AND ST_DWithin(a.shape,b.shape,400)) AS overlap`,
    [
      JSON.stringify(corridors.map(({ sector, geometry }) => ({ sector, geometry }))),
      input.heldOutSector,
    ],
  );
  if (spatialCheck.rows[0].overlap) throw new Error('SPATIAL_HOLDOUT_OVERLAPS_200M_CORRIDORS');
  await sql.query(`CREATE TEMP TABLE study_incidents(
    category text, location geography(Point,4326), observed_at timestamptz,
    published_at timestamptz, valid_until timestamptz, demo boolean
  ) ON COMMIT DROP`);
  for (let offset = 0; offset < input.incidents.length; offset += 4000) {
    await sql.query(
      `INSERT INTO study_incidents
      SELECT category, ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography,
        observed_at,published_at,valid_until,false
      FROM jsonb_to_recordset($1) AS i(category text,lng float8,lat float8,
        observed_at timestamptz,published_at timestamptz,valid_until timestamptz)`,
      [
        JSON.stringify(
          input.incidents.slice(offset, offset + 4000).map((i) => ({
            category: i.category,
            ...i.location,
            observed_at: i.observedAt,
            published_at: i.publishedAt,
            valid_until: i.validUntil,
          })),
        ),
      ],
    );
  }
  await sql.query('CREATE INDEX ON study_incidents USING gist(location)');
  const rowQuery = `SELECT evidence.*, EXISTS (
    SELECT 1 FROM pg_temp.study_incidents i
    WHERE i.published_at>$2::timestamptz AND i.published_at<=$2::timestamptz+interval '6 hours'
      AND ST_DWithin(i.location,ST_GeomFromGeoJSON($1)::geography,200)
    ) AS predicted_event FROM (${evidenceQuery(true)}) AS evidence`;
  for (const c of corridors) {
    const held: Example[] = [];
    for (let t = c.heldOut ? validationUntil : from; t < through; t += SIX_HOURS_MS) {
      const at = new Date(t);
      const {
        rows: [e],
      } = await sql.query(rowQuery, [JSON.stringify(c.geometry), at, false]);
      const ratio = Number(e.coverage);
      if (
        RiskPolicy.unknownCause({ samples: e.samples, ratio, syncedAt: t, validatedModel: true }, t)
      )
        continue;
      const sample = {
        x: RiskPolicy.features(e.samples, e.severe, e.recent, (at.getUTCHours() + 19) % 24, ratio),
        y: Number(e.predicted_event),
      };
      if (c.heldOut) spatial.push(sample);
      else if (t < trainUntil) train.push(sample);
      else if (t < validationUntil) validation.push(sample);
      else temporal.push(sample);
      if (t >= validationUntil) held.push(sample);
    }
    const positives = held.reduce((sum, r) => sum + r.y, 0);
    if (held.length >= 12 && positives >= 3 && held.length - positives >= 3) {
      for (const id of c.cells) coverage.add(id);
    }
  }
} finally {
  await sql.query('ROLLBACK').catch(() => {});
  await sql.end();
}
const counts = {
  train: train.length,
  validation: validation.length,
  temporal: temporal.length,
  spatial: spatial.length,
};
if (train.length < 48 || [validation, temporal, spatial].some((rows) => rows.length < 24)) {
  console.log(
    JSON.stringify({ validated: false, reason: 'INSUFFICIENT_ELIGIBLE_EXAMPLES', counts }),
  );
  process.exitCode = 1;
} else {
  const { w, bias, predict } = fit(train);
  const prevalence = train.reduce((sum, s) => sum + s.y, 0) / train.length;
  const evaluation = {
    validation: evaluate(validation, predict, prevalence),
    temporal: evaluate(temporal, predict, prevalence),
    spatial: evaluate(spatial, predict, prevalence),
  };
  const scores = validation.map((r) => predict(r.x)).sort((a, b) => a - b);
  const datasetSha256 = hash(bytes);
  const version = `live-${datasetSha256.slice(0, 12)}`;
  const model = exportOnnx(w, bias);
  const candidate = {
    version,
    datasetSha256,
    sha256: hash(model),
    featureSchema: 'vsafe-risk-v1',
    trainingData: input.source,
    target: LIVE_RISK_TARGET,
    study: {
      reference: input.reference,
      from: new Date(from).toISOString(),
      trainUntil: new Date(trainUntil).toISOString(),
      validationUntil: new Date(validationUntil).toISOString(),
      observedThrough: new Date(through).toISOString(),
      heldOutSector: input.heldOutSector,
    },
    validUntil: new Date(through + MODEL_MAX_AGE_MS).toISOString(),
    coverageCells: [...coverage].sort(),
    thresholds: [
      scores[Math.floor(scores.length / 3)],
      scores[Math.floor((2 * scores.length) / 3)],
    ],
    evaluation,
  };
  const validated =
    through + MODEL_MAX_AGE_MS > Date.now() &&
    acceptRiskMetrics(evaluation) &&
    LiveRiskReleaseSchema.safeParse({ ...candidate, validated: true }).success;
  const manifest = { ...candidate, validated };
  const directory = path.join(root, '.local', 'models', version);
  await mkdir(directory, { recursive: true });
  // Publish the manifest last. Runtime verifies that the model bytes match it.
  for (const [name, content] of [
    ['risk-live.onnx', model],
    ['risk-live.json', JSON.stringify(manifest, null, 2) + '\n'],
  ] as const) {
    const temporary = path.join(directory, `${name}.${process.pid}.partial`);
    try {
      await writeFile(temporary, content);
      await rename(temporary, path.join(directory, name));
    } finally {
      await rm(temporary, { force: true });
    }
  }
  console.log(JSON.stringify({ version, validated, counts, evaluation, directory }, null, 2));
  if (!validated && input.source !== 'simulation') process.exitCode = 1;
}
