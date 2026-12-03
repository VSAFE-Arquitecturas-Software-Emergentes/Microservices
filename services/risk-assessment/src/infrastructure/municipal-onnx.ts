import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as ort from 'onnxruntime-node';
import { workspacePath } from '@vsafe/platform';
import type { Geometry, HistoricalContext } from '@vsafe/contracts';

type Cell = { cell: string; lng: number; lat: number; features: number[]; historySamples: number };
// This adapter evaluates a frozen historical snapshot, never today's risk.
export class MunicipalOnnx {
  private session?: ort.InferenceSession;
  private meta: any;
  private catalog: any;
  private cells = new Map<string, Cell>();
  async load() {
    try {
      const [model, metadata, catalog] = await Promise.all([
        readFile(workspacePath('packages/models/municipal-activity.onnx')),
        readFile(workspacePath('packages/models/municipal-activity.json'), 'utf8'),
        readFile(workspacePath('packages/models/municipal-catalog.json')),
      ]);
      const m = JSON.parse(metadata),
        c = JSON.parse(catalog.toString());
      const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
      if (
        m.sha256 !== hash(model) ||
        m.catalogSha256 !== hash(catalog) ||
        m.featureSchema !== 'vsafe-municipal-activity-v1' ||
        c.schema !== m.featureSchema ||
        m.trainingData !== 'municipal-open-data' ||
        m.validated !== true ||
        m.validationScope !== 'historical-recorded-municipal-activity-only'
      )
        throw new Error('HISTORICAL_MODEL_INVALID');
      this.session = await ort.InferenceSession.create(model, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 1,
      });
      this.meta = m;
      this.catalog = c;
      this.cells = new Map(c.cells.map((cell: Cell) => [cell.cell, cell]));
    } catch {
      this.session = undefined;
      console.warn('Historical ONNX unavailable');
    }
  }
  card() {
    if (!this.session) return { available: false };
    const cell = this.cells.get(this.meta.examples.at(-1).cell)!;
    return {
      available: true,
      version: this.meta.version,
      runtime: 'ONNX Runtime CPU',
      scope: this.meta.validationScope,
      source: this.meta.source,
      evaluation: this.meta.evaluation,
      partitions: this.meta.partitions,
      thresholds: this.meta.thresholds,
      limitations: this.meta.limitations,
      snapshotAt: this.catalog.snapshotAt,
      example: {
        origin: { lat: cell.lat - 0.0007, lng: cell.lng - 0.0007 },
        destination: { lat: cell.lat + 0.0007, lng: cell.lng + 0.0007 },
      },
    };
  }
  async predict(features: number[]) {
    if (!this.session || features.length !== 5 || features.some((x) => !Number.isFinite(x)))
      throw new Error('HISTORICAL_MODEL_UNAVAILABLE');
    const out = await this.session.run({
      features: new ort.Tensor('float32', Float32Array.from(features), [1, 5]),
    });
    const score = Number(out.score.data[0]);
    if (!Number.isFinite(score) || score < 0 || score > 1) throw new Error('INVALID_INFERENCE');
    return score;
  }
  async assess(geometry: Geometry): Promise<HistoricalContext> {
    const base: HistoricalContext = {
      status: 'MODEL_UNAVAILABLE',
      index: null,
      band: null,
      coverage: 0,
      sampleCount: 0,
      modelVersion: this.meta?.version || 'unavailable',
      snapshotAt: this.catalog?.snapshotAt || null,
      sourceUrl: this.meta?.source.url || '',
      period: this.meta?.source.period || null,
      scope: 'HISTORICAL_MUNICIPAL_ACTIVITY',
    };
    if (!this.session) return base;
    const selected = new Map<string, Cell>();
    let coveredMeters = 0,
      totalMeters = 0,
      sampledPoints = 0;
    const coords = geometry.coordinates;
    // Length-weighted samples approximately every 50m; bounded by the Lima route search area.
    for (let i = 1; i < coords.length; i++) {
      const [a, b] = [coords[i - 1], coords[i]];
      const meters = Math.hypot((b[0] - a[0]) * 108000, (b[1] - a[1]) * 111000);
      if (meters === 0) continue;
      const steps = Math.ceil(meters / 50);
      sampledPoints += steps;
      if (sampledPoints > 20000) return { ...base, status: 'OUTSIDE_COVERAGE' };
      totalMeters += meters;
      for (let k = 0; k < steps; k++) {
        const f = (k + 0.5) / steps;
        const key = `${Math.floor((a[0] + (b[0] - a[0]) * f) / 0.005)},${Math.floor((a[1] + (b[1] - a[1]) * f) / 0.005)}`;
        const cell = this.cells.get(key);
        if (cell) {
          coveredMeters += meters / steps;
          selected.set(key, cell);
        }
      }
    }
    const coverage = totalMeters ? Math.min(1, coveredMeters / totalMeters) : 0;
    if (coverage < 0.8) return { ...base, status: 'OUTSIDE_COVERAGE', coverage };
    let scores: number[];
    try {
      scores = await Promise.all([...selected.values()].map((c) => this.predict(c.features)));
    } catch {
      return { ...base, coverage };
    }
    const index = scores.reduce((a, b) => a + b, 0) / scores.length;
    return {
      ...base,
      status: 'AVAILABLE',
      index,
      coverage,
      sampleCount: [...selected.values()].reduce((a, c) => a + c.historySamples, 0),
      band:
        index < this.meta.thresholds[0]
          ? 'LOWER'
          : index < this.meta.thresholds[1]
            ? 'TYPICAL'
            : 'HIGHER',
    };
  }
}
