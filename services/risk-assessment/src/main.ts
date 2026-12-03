import 'dotenv/config';
import { database, serve, EventRuntime, loadEnvironment } from '@vsafe/platform';
import { RiskService } from './application/risk-service';
import { PgEvidence } from './infrastructure/pg-evidence';
import { OnnxInference } from './infrastructure/onnx-adapter';
import { RiskController } from './interfaces/controller';
import { MunicipalOnnx } from './infrastructure/municipal-onnx';
import { LocalAssistant } from './infrastructure/local-assistant';
import { OnDemandAssistant } from './infrastructure/on-demand-assistant';
import { ExplainService } from './application/explain-service';
async function main() {
  loadEnvironment();
  const pool = database('risk-assessment');
  const repo = new PgEvidence(pool);
  const model = new OnnxInference();
  await model.load();
  const historical = new MunicipalOnnx();
  await historical.load();
  const idleMs = Number(process.env.ASSISTANT_IDLE_MS || 0);
  const onDemand = idleMs > 0 ? new OnDemandAssistant(idleMs) : undefined;
  const assistant = onDemand || new LocalAssistant();
  if (process.env.ASSISTANT_ENABLED === 'true')
    void assistant
      .load()
      .then(() => console.log('Local ONNX assistant ready'))
      .catch(() => console.warn('Assistant weights unavailable; using labelled factual template'));
  const explain = new ExplainService(historical, assistant);
  const service = new RiskService(repo, model, process.env.DATA_MODE === 'demo', historical);
  let connected = false;
  const sync = async () => {
    try {
      await repo.reconcile();
      connected = true;
    } catch {}
  };
  await sync();
  const timer = setInterval(() => {
    if (!connected) void sync();
  }, 5000);
  timer.unref();
  const events = new EventRuntime(
    pool,
    'risk-assessment',
    ['IncidentPublished', 'IncidentExpired', 'IncidentWatermark'],
    (e) => repo.apply(e),
  );
  events.start();
  const app = await serve(
    'risk-assessment',
    [RiskController],
    [
      { provide: RiskService, useValue: service },
      { provide: ExplainService, useValue: explain },
    ],
    pool,
  );
  app.getHttpServer().on('close', () => {
    onDemand?.stop();
    clearInterval(timer);
    void events.stop();
    void pool.end();
  });
}
void main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
