import type { Geometry } from '@vsafe/contracts';
import { z } from 'zod';

export const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
export const DAY_MS = 4 * SIX_HOURS_MS;
export const MODEL_MAX_AGE_MS = 30 * DAY_MS;
export const LIVE_RISK_TARGET = 'vsafe-published-report-within-200m-next-6h';
const CELL_DEGREES = 0.005;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const metric = z
  .object({
    rows: z.number().int().positive(),
    positiveRows: z.number().int().nonnegative(),
    negativeRows: z.number().int().nonnegative(),
    brier: z.number().min(0).max(1),
    baselineBrier: z.number().min(0).max(1),
    rocAuc: z.number().min(0).max(1),
  })
  .strict();
export const RiskModelMetrics = z
  .object({
    validation: metric,
    temporal: metric,
    spatial: metric,
  })
  .strict();
export type RiskModelEvaluation = z.infer<typeof RiskModelMetrics>;

export function acceptRiskMetrics(evaluation: RiskModelEvaluation): boolean {
  return Object.values(evaluation).every(
    (m) =>
      m.positiveRows >= 12 &&
      m.negativeRows >= 12 &&
      m.rows === m.positiveRows + m.negativeRows &&
      m.brier < m.baselineBrier &&
      m.rocAuc >= 0.6,
  );
}

export const LiveRiskReleaseSchema = z
  .object({
    version: z.string().regex(/^live-[a-f0-9]{12}$/),
    sha256: hash,
    datasetSha256: hash,
    featureSchema: z.literal('vsafe-risk-v1'),
    trainingData: z.literal('observed-vsafe-published-reports'),
    target: z.literal(LIVE_RISK_TARGET),
    validated: z.literal(true),
    study: z
      .object({
        reference: z.string().min(3).max(120),
        from: z.iso.datetime(),
        trainUntil: z.iso.datetime(),
        validationUntil: z.iso.datetime(),
        observedThrough: z.iso.datetime(),
        heldOutSector: z.string().min(1).max(60),
      })
      .strict(),
    validUntil: z.iso.datetime(),
    thresholds: z.tuple([z.number().gt(0).lt(1), z.number().gt(0).lt(1)]),
    coverageCells: z
      .array(z.string().regex(/^-\d+,-\d+$/))
      .min(1)
      .max(4096),
    evaluation: RiskModelMetrics,
  })
  .strict()
  .refine((m) => {
    const [from, train, validation, observed] = [
      m.study.from,
      m.study.trainUntil,
      m.study.validationUntil,
      m.study.observedThrough,
    ].map(Date.parse);
    return (
      train - from >= 21 * DAY_MS &&
      validation - train >= 7 * DAY_MS &&
      observed - validation >= 7 * DAY_MS &&
      [from, train, validation, observed].every((timestamp) => timestamp % SIX_HOURS_MS === 0) &&
      Date.parse(m.validUntil) === observed + MODEL_MAX_AGE_MS &&
      m.thresholds[0] < m.thresholds[1] &&
      acceptRiskMetrics(m.evaluation)
    );
  }, 'The release requires covered, chronological temporal and spatial validation');
export type LiveRiskRelease = z.infer<typeof LiveRiskReleaseSchema>;

function cell(lng: number, lat: number) {
  return `${Math.floor(lng / CELL_DEGREES)},${Math.floor(lat / CELL_DEGREES)}`;
}

/** Sample segments as well as vertices so a sparse line cannot jump over uncovered cells. */
export function routeCells(geometry: Geometry): Set<string> | null {
  if (geometry.coordinates.length < 2) return null;
  const cells = new Set<string>();
  let total = 0;
  for (let i = 1; i < geometry.coordinates.length; i++) {
    const [a, b] = geometry.coordinates[i - 1];
    const [c, d] = geometry.coordinates[i];
    if (![a, b, c, d].every(Number.isFinite)) return null;
    const steps = Math.max(1, Math.ceil(Math.hypot((c - a) * 111_320, (d - b) * 111_320) / 25));
    if ((total += steps) > 20_000) return null;
    for (let k = 0; k <= steps; k++)
      cells.add(cell(a + ((c - a) * k) / steps, b + ((d - b) * k) / steps));
  }
  return cells;
}

export function liveModelCause(
  release: LiveRiskRelease,
  covered: ReadonlySet<string>,
  geometry: Geometry,
  now: number,
): 'LIVE_MODEL_EXPIRED' | 'OUTSIDE_LIVE_MODEL_SCOPE' | null {
  if (now < Date.parse(release.study.observedThrough) || now >= Date.parse(release.validUntil)) {
    return 'LIVE_MODEL_EXPIRED';
  }
  const cells = routeCells(geometry);
  if (!cells || [...cells].some((id) => !covered.has(id))) return 'OUTSIDE_LIVE_MODEL_SCOPE';
  return null;
}
