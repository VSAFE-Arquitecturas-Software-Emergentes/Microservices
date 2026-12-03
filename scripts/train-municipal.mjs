// Reproducible temporal experiment. A recorded municipal intervention is not a crime label.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { parse } from 'csv-parse/sync';
import { format, resolveConfig } from 'prettier';
import path from 'node:path';
import { root } from './lib.mjs';
const require = createRequire(import.meta.url);
const { onnx } = require('onnx-proto');
const input = process.argv[2] || '.local/datasets/sjm-20260610.csv';
const bytes = await readFile(path.resolve(root, input));
const sourceHash = createHash('sha256').update(bytes).digest('hex');
const raw = parse(bytes, { columns: true, bom: true, skip_empty_lines: true, trim: true });
const seen = new Set();
const rows = [];
const rejected = { duplicate: 0, coordinate: 0, date: 0 };
for (const r of raw) {
  const lat = Number(r.LATITUD?.replace(',', '.')),
    lng = Number(r.LONGITUD?.replace(',', '.'));
  const d = r.FECHA_REGISTRO,
    h = r.HORA_REGISTRO;
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -12.22 ||
    lat > -12.13 ||
    lng < -77.01 ||
    lng > -76.94
  ) {
    rejected.coordinate++;
    continue;
  }
  if (!/^\d{8}$/.test(d) || !/^\d{2}:\d{2}/.test(h)) {
    rejected.date++;
    continue;
  }
  const ms = Date.parse(
    `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${h.slice(0, 5)}:00-05:00`,
  );
  if (!Number.isFinite(ms)) {
    rejected.date++;
    continue;
  }
  if (seen.has(r.ID_INCIDENCIA)) {
    rejected.duplicate++;
    continue;
  }
  seen.add(r.ID_INCIDENCIA);
  // Approximately 500m cells; publish aggregates only, never addresses or row identifiers.
  const cell = `${Math.floor(lng / 0.005)},${Math.floor(lat / 0.005)}`;
  rows.push({ cell, ms, slot: Math.floor((ms - 5 * 3600_000) / (6 * 3600_000)) });
}
if (rows.length < 200) throw new Error('Insufficient usable observations');
rows.sort((a, b) => a.ms - b.ms);
// Exclude partial boundary slots from the labeled windows and predictor history.
const start = rows[0].slot + 1,
  end = rows.at(-1).slot - 1;
const trainEnd = start + Math.floor((end - start) * 0.6),
  valEnd = start + Math.floor((end - start) * 0.8);
const counts = new Map();
const firstSeen = new Map();
for (const r of rows) {
  if (r.slot < start || r.slot > end) continue;
  const key = `${r.cell}/${r.slot}`;
  counts.set(key, (counts.get(key) || 0) + 1);
  if (!firstSeen.has(r.cell)) firstSeen.set(r.cell, r.slot);
}
const count = (cell, t) => counts.get(`${cell}/${t}`) || 0;
const cells = [...firstSeen.keys()].filter((c) => firstSeen.get(c) < trainEnd - 8).sort();
const features = (cell, t) => {
  let previous = 0,
    sameHour = 0,
    week = 0;
  for (let k = 1; k <= 4; k++) previous += count(cell, t - k);
  for (let k = 1; k <= 7; k++) sameHour += count(cell, t - k * 4);
  for (let k = 1; k <= 28; k++) week += count(cell, t - k);
  return [
    Math.min(previous / 10, 1),
    Math.min(sameHour / 14, 1),
    Math.min(week / 35, 1),
    (((t % 4) + 4) % 4) / 3,
    new Date(t * 6 * 3600_000 + 5 * 3600_000).getUTCDay() / 6,
  ];
};
const samples = [];
for (let t = start + 28; t <= end; t++)
  for (const cell of cells)
    if (firstSeen.get(cell) < t - 4)
      samples.push({ cell, t, x: features(cell, t), y: count(cell, t) > 0 ? 1 : 0 });
const train = samples.filter((r) => r.t < trainEnd),
  validation = samples.filter((r) => r.t >= trainEnd && r.t < valEnd),
  test = samples.filter((r) => r.t >= valEnd);
if ([train, validation, test].some((x) => x.length < 50))
  throw new Error('Insufficient temporal partitions');
const w = Array(5).fill(0);
let bias = 0;
const sigmoid = (x) => 1 / (1 + Math.exp(-Math.max(-35, Math.min(35, x))));
const predict = (x) => sigmoid(bias + x.reduce((s, v, i) => s + v * w[i], 0));
for (let epoch = 0; epoch < 1600; epoch++) {
  const gradient = Array(5).fill(0);
  let db = 0;
  for (const { x, y } of train) {
    const e = predict(x) - y;
    db += e;
    for (let j = 0; j < 5; j++) gradient[j] += e * x[j];
  }
  bias -= (0.8 * db) / train.length;
  for (let j = 0; j < 5; j++) w[j] -= 0.8 * (gradient[j] / train.length + 0.0001 * w[j]);
}
const prevalence = train.reduce((s, r) => s + r.y, 0) / train.length;
function metrics(data) {
  const predictions = data.map((r) => ({ ...r, p: predict(r.x) }));
  const brier = predictions.reduce((s, r) => s + (r.p - r.y) ** 2, 0) / data.length;
  const baselineBrier = data.reduce((s, r) => s + (prevalence - r.y) ** 2, 0) / data.length;
  const sorted = [...predictions].sort((a, b) => a.p - b.p);
  let positives = 0,
    negatives = 0,
    rankSum = 0;
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (j < sorted.length && sorted[j].p === sorted[i].p) j++;
    for (let k = i; k < j; k++) {
      if (sorted[k].y) {
        positives++;
        rankSum += (i + 1 + j) / 2;
      } else negatives++;
    }
    i = j;
  }
  const auc =
    positives && negatives
      ? (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives)
      : null;
  return {
    rows: data.length,
    positiveRows: positives,
    negativeRows: negatives,
    brier,
    baselineBrier,
    rocAuc: auc,
    accuracy: predictions.filter((r) => (r.p >= 0.5 ? 1 : 0) === r.y).length / data.length,
  };
}
const scores = validation.map((r) => predict(r.x)).sort((a, b) => a - b);
const thresholds = [
  scores[Math.floor(scores.length / 3)],
  scores[Math.floor((2 * scores.length) / 3)],
];
const evaluation = { train: metrics(train), validation: metrics(validation), test: metrics(test) };
const accepted =
  evaluation.validation.rocAuc >= 0.6 &&
  evaluation.test.rocAuc >= 0.6 &&
  evaluation.test.brier < evaluation.test.baselineBrier;
const tensor = (name, dims, data) => ({ name, dims, dataType: 1, floatData: data });
const value = (name, dim) => ({
  name,
  type: { tensorType: { elemType: 1, shape: { dim: [{ dimParam: 'batch' }, { dimValue: dim }] } } },
});
const model = {
  irVersion: 8,
  opsetImport: [{ domain: '', version: 13 }],
  producerName: 'VSafe municipal historical experiment',
  graph: {
    name: 'municipal-recorded-activity',
    input: [value('features', 5)],
    output: [value('score', 1)],
    initializer: [tensor('weights', [5, 1], w), tensor('bias', [1], [bias])],
    node: [
      { opType: 'MatMul', input: ['features', 'weights'], output: ['linear'] },
      { opType: 'Add', input: ['linear', 'bias'], output: ['logit'] },
      { opType: 'Sigmoid', input: ['logit'], output: ['score'] },
    ],
  },
};
const error = onnx.ModelProto.verify(model);
if (error) throw new Error(error);
const modelBytes = onnx.ModelProto.encode(onnx.ModelProto.create(model)).finish();
const source = {
  title: 'Incidencias atendidas por el CCO de San Juan de Miraflores',
  publisher: 'Municipalidad Distrital de San Juan de Miraflores',
  url: 'https://www.datosabiertos.gob.pe/dataset/relaci%C3%B3n-de-incidencias-atendidas-por-el-centro-de-control-de-operaciones-cco-municipalidad',
  download:
    'https://www.datosabiertos.gob.pe/sites/default/files/incidencias_seguridad_sjm_20260610.csv',
  license: 'ODC-By 1.0',
  sha256: sourceHash,
  period: { from: new Date(rows[0].ms).toISOString(), to: new Date(rows.at(-1).ms).toISOString() },
  rawRows: raw.length,
  acceptedRows: rows.length,
  rejected,
};
// Keep only counts/feature vectors in a fixed held-out snapshot for public demonstration.
const snapshot = cells.map((cell) => {
  const [ix, iy] = cell.split(',').map(Number);
  return {
    cell,
    lng: (ix + 0.5) * 0.005,
    lat: (iy + 0.5) * 0.005,
    features: features(cell, valEnd),
    historySamples: rows.filter((r) => r.cell === cell && r.slot >= start && r.slot < valEnd)
      .length,
  };
});
const examples = test
  .filter((r) => r.t === valEnd)
  .map((r) => ({ cell: r.cell, features: r.x, observed: r.y, score: predict(r.x) }))
  .sort((a, b) => a.score - b.score);
const catalog = {
  schema: 'vsafe-municipal-activity-v1',
  snapshotAt: new Date(valEnd * 6 * 3600_000 + 5 * 3600_000).toISOString(),
  cellDegrees: 0.005,
  cells: snapshot,
  source,
};
const dir = path.join(root, 'packages/models');
const style = await resolveConfig(path.join(dir, 'municipal-activity.json'));
const renderJson = (data) => format(JSON.stringify(data, null, 2), { ...style, parser: 'json' });
const catalogBytes = Buffer.from(await renderJson(catalog));
const meta = {
  version: 'sjm-recorded-activity-v1',
  featureSchema: catalog.schema,
  features: ['previous24h', 'sameSlotPrevious7days', 'previous7days', 'sixHourSlot', 'weekday'],
  trainingData: 'municipal-open-data',
  validationScope: 'historical-recorded-municipal-activity-only',
  validated: accepted,
  sha256: createHash('sha256').update(modelBytes).digest('hex'),
  catalogSha256: createHash('sha256').update(catalogBytes).digest('hex'),
  thresholds,
  evaluation,
  source,
  partitions: {
    trainBefore: new Date(trainEnd * 6 * 3600_000 + 5 * 3600_000).toISOString(),
    validationBefore: catalog.snapshotAt,
    testBefore: new Date((end + 1) * 6 * 3600_000 + 5 * 3600_000).toISOString(),
  },
  target:
    'At least one municipal record in an approximately 500m cell during the next six-hour interval. Zero denotes absence of a recorded intervention.',
  selection:
    'Cells observed before the training cutoff. Only complete six-hour slots. All predictors use strictly earlier slots. Thresholds use validation predictions only.',
  acceptance:
    'Validation and test ROC AUC >= 0.60 and test Brier better than training-prevalence baseline',
  limitations: [
    'The source spans 26 calendar days from one municipality. Spatial and temporal transfer require separate validation.',
    'Municipal interventions include public order, assistance and obstruction.',
    'Coverage reflects observed cells and municipal reporting intensity.',
    'Historical context describes the observed period and geography.',
  ],
  examples: [examples[0], examples[Math.floor(examples.length / 2)], examples.at(-1)].filter(
    Boolean,
  ),
};
await mkdir(dir, { recursive: true });
await writeFile(path.join(dir, 'municipal-activity.onnx'), modelBytes);
await writeFile(path.join(dir, 'municipal-activity.json'), await renderJson(meta));
await writeFile(path.join(dir, 'municipal-catalog.json'), catalogBytes);
console.log(
  JSON.stringify(
    {
      model: meta.version,
      accepted,
      rows: source.acceptedRows,
      cells: cells.length,
      thresholds,
      evaluation,
    },
    null,
    2,
  ),
);
