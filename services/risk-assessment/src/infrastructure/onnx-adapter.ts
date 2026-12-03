import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import * as ort from 'onnxruntime-node';
import { workspacePath } from '@vsafe/platform';
import { InferencePort } from '../application/risk-service';
import { LiveRiskReleaseSchema } from '../domain/live-risk-model';
const location = (file: string) => (isAbsolute(file) ? file : workspacePath(file));
export class OnnxInference implements InferencePort {
  private session?: ort.InferenceSession;
  private meta: ReturnType<InferencePort['metadata']> = {
    version: 'unavailable',
    validated: false,
    synthetic: false,
  };
  async load() {
    try {
      const bytes = await readFile(
        location(process.env.MODEL_PATH || 'packages/models/risk-demo.onnx'),
      );
      const m = JSON.parse(
        await readFile(
          location(process.env.MODEL_METADATA_PATH || 'packages/models/risk-demo.json'),
          'utf8',
        ),
      );
      if (
        createHash('sha256').update(bytes).digest('hex') !== m.sha256 ||
        m.featureSchema !== 'vsafe-risk-v1'
      )
        throw new Error('MODEL_CHECKSUM_OR_SCHEMA');
      const synthetic = m.trainingData === 'synthetic';
      const live = synthetic ? undefined : LiveRiskReleaseSchema.parse(m);
      this.session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['cpu'],
        intraOpNumThreads: 1,
      });
      this.meta = {
        version: m.version,
        validated: m.validated === true,
        synthetic,
        live,
      };
    } catch {
      this.session = undefined;
      this.meta = { version: 'unavailable', validated: false, synthetic: false };
      console.warn('ONNX unavailable: risk results will be UNKNOWN');
    }
  }
  metadata() {
    return this.meta;
  }
  async predict(features: number[]) {
    if (!this.session) throw new Error('MODEL_UNAVAILABLE');
    const out = await this.session.run({
      features: new ort.Tensor('float32', Float32Array.from(features), [1, 5]),
    });
    return Number(out.score.data[0]);
  }
}
